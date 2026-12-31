#!/usr/bin/env bash
# Tests for deploy/sbx/host-agent.sh (template lifecycle spec §6.1), with curl and template-build.sh
# mocked on PATH: a fake control plane that hands out one build and records every report, and a fake
# build that writes a template record and manifest where template-build.sh would. What must hold:
# the token is sent only from a 0600 header file (never argv, never output); a successful build is
# reported `built` with the record and manifest as files; a failed one `failed` with its exit; a
# gate record is checked against its digest before the build; no build is claimed below the disk
# floor or without a registry login; nothing that names where an image lives leaves the host (a
# failure's reason and log redacted, a record naming SBX_REGISTRY not sent); the wanted state starts
# installed workers and stops unwanted ones (systemctl mocked), each reported, under a lock that
# --wanted-only runs share; the inventory reports the host's memory (/proc and the workers' slices'
# memory.stat, under SBX_SYS_ROOT), every active sbx-worker@ unit as running (a template record or
# not), and a memory file of the wrong size is reported and never started;
# at most SBX_START_CONCURRENCY workers start at once, never waited on, and the measured start time is
# reported; a graced build is kept running, never started; the egress step (journalctl mocked) ships
# only this host's sandboxes' proxy events, as written, never acting on moca-egress; a retired build
# is removed only when named and matched by this host's own record, never under a running worker;
# with SBX_SHARED, a sealed build is published to the shared dist and unpublished as named, and a
# published build is copied, probe-restored and only then held (§5);
# and the agent refuses its own bad settings before it calls anything.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }
A="$SRC/deploy/sbx/host-agent.sh"
TOKEN="$(printf 'a%.0s' {1..64})"
DIGEST="3d3e705ff379defc6684c220f97fc8701df4e06fce8fa8841c13d3ff8cef7746"
GATE='{"gate":{"passed":true}}'
GATE_SHA="$(printf '%s' "$GATE" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)"

mkdir -p "$TMP/bin" "$TMP/srv/templates" "$TMP/srv/snapshots" "$TMP/state"
# curl: the fake control plane. Logs its argv; answers only with the bearer from a header file.
cat >"$TMP/bin/curl" <<'MOCK'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$MOCK_LOG"
args=("$@") hdr='' url='' data='' method=GET outf='' wfmt='' ddata=''
for ((i = 0; i < ${#args[@]}; i++)); do
  [[ "${args[$i]}" == -H && "${args[$((i + 1))]:-}" == @* ]] && hdr="${args[$((i + 1))]#@}"
  [[ "${args[$i]}" == --data-binary ]] && data="${args[$((i + 1))]#@}"
  [[ "${args[$i]}" == -X ]] && method="${args[$((i + 1))]}"
  [[ "${args[$i]}" == https://* ]] && url="${args[$i]}"
  [[ "${args[$i]}" == -o ]] && outf="${args[$((i + 1))]}"
  [[ "${args[$i]}" == -w ]] && wfmt=1
  [[ "${args[$i]}" == -d ]] && ddata="${args[$((i + 1))]}"
done
# A worker's control socket (step 2's drain-if-idle): no bearer, no --proto. The worker's answer is
# $MOCK_STATE/drain-<worker>; with no such file, no socket (curl exit 7). Each call's worker goes to
# drain-calls. The maintenance drain's /drain (plan 4c D4): each call goes to ctl-calls as
# `<method> <worker> <body>`; the answer is $MOCK_STATE/ctl-post-<worker> (POST) or ctl-delete-<worker>
# (DELETE); ctl-post-status-<worker> (or ctl-delete-status-<worker>) makes it an HTTP error, as -f
# reports one (exit 22); with no answer file, no socket (exit 7).
if [[ " $* " == *" --unix-socket "* ]]; then
  for ((i = 0; i < ${#args[@]}; i++)); do [[ "${args[$i]}" != --unix-socket ]] || sock="${args[$((i + 1))]}"; done
  w="${sock#/run/sbx/workers/}"; w="${w%/control.sock}"
  if [[ "${!#}" == http://localhost/drain ]]; then
    printf '%s %s %s\n' "$method" "$w" "${ddata:-}" >>"$MOCK_STATE/ctl-calls"
    [[ " $* " != *" --proto "* && -z "$hdr" ]] || { echo 'curl: the control socket was called with --proto or a header' >&2; exit 2; }
    m=post; [[ "$method" != DELETE ]] || m=delete
    [[ ! -f "$MOCK_STATE/ctl-$m-status-$w" ]] || { echo "curl: (22) The requested URL returned error: $(<"$MOCK_STATE/ctl-$m-status-$w")" >&2; exit 22; }
    [[ -f "$MOCK_STATE/ctl-$m-$w" ]] || { echo "curl: (7) Couldn't connect to server" >&2; exit 7; }
    cat "$MOCK_STATE/ctl-$m-$w"; exit 0
  fi
  printf '%s\n' "$w" >>"$MOCK_STATE/drain-calls"
  [[ " $* " != *" --proto "* && -z "$hdr" ]] || { echo 'curl: the control socket was called with --proto or a header' >&2; exit 2; }
  [[ -f "$MOCK_STATE/drain-$w" ]] || { echo "curl: (7) Couldn't connect to server" >&2; exit 7; }
  cat "$MOCK_STATE/drain-$w"; exit 0
fi
[[ -n "$hdr" && "$(cat "$hdr")" == "Authorization: Bearer $(cat "$MOCK_TOKEN_FILE")" ]] || { echo 'curl: (22) 401' >&2; exit 22; }
path="${url#https://cp.example.invalid}"
[[ -z "$data" ]] || cp "$data" "$MOCK_STATE/$(printf '%s' "$method$path" | tr '/' '_')"
case "$method $path" in
"POST /v1/hosts/host-1/inventory") echo '{"host":"host-1","holds":0}' ;;
"POST /v1/hosts/host-1/builds/claim") cat "$MOCK_STATE/claim-answer" ;;
"GET /v1/hosts/host-1/blobs/"*) printf '{"sha256":"x","base64":"%s"}' "$(printf '%s' "$MOCK_GATE" | base64)" ;;
"POST /v1/hosts/host-1/builds/"*/log) echo '{"appended":1}' ;;
"POST /v1/hosts/host-1/builds/"*/report) echo '{"status":"registered","buildId":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}' ;;
"GET /v1/hosts/host-1/wanted")
  # wanted-later: the answer from a run's second read on (a sandbox created after the first).
  if [[ -f "$MOCK_STATE/wanted-later" && -f "$MOCK_STATE/wanted-read" ]]; then cat "$MOCK_STATE/wanted-later"; else cat "$MOCK_STATE/wanted-answer"; fi
  touch "$MOCK_STATE/wanted-read" ;;
"GET /v1/hosts/host-1/wanted?"*)
  # The long-poll form (#1281). Each query goes to wanted-queries. wait=0 (activation's read): the
  # n-th answer is lp-answer-<n> when present, else wanted-answer. A held read (wait=N&since=V)
  # answers at once (the test's clock is the loop's own count): the n-th one lp-held-<n> when
  # present, else wanted-answer; with the status lp-held-status-<n> (000: no answer), or 503 with
  # lp-held-fail. As api() calls it (-fsS, the body on stdout) or as api_status does (-o, -w).
  q="${path#*\?}"; printf '%s\n' "$q" >>"$MOCK_STATE/wanted-queries"
  if [[ "$q" == wait=0 ]]; then
    n=$(($(cat "$MOCK_STATE/lp-reads" 2>/dev/null || echo 0) + 1)); echo "$n" >"$MOCK_STATE/lp-reads"
    if [[ -f "$MOCK_STATE/lp-answer-$n" ]]; then cat "$MOCK_STATE/lp-answer-$n"; else cat "$MOCK_STATE/wanted-answer"; fi
  else
    n=$(($(cat "$MOCK_STATE/lp-held-reads" 2>/dev/null || echo 0) + 1)); echo "$n" >"$MOCK_STATE/lp-held-reads"
    st=200; [[ ! -f "$MOCK_STATE/lp-held-fail" ]] || st=503
    [[ ! -f "$MOCK_STATE/lp-held-status-$n" ]] || st="$(<"$MOCK_STATE/lp-held-status-$n")"
    body="$MOCK_STATE/wanted-answer"; [[ ! -f "$MOCK_STATE/lp-held-$n" ]] || body="$MOCK_STATE/lp-held-$n"
    [[ "$st" != 000 ]] || { echo 'curl: (28) Operation timed out' >&2; [[ -z "$wfmt" ]] || printf 000; exit 28; }
    if [[ -n "$outf" ]]; then
      if [[ "$st" == 200 ]]; then cat "$body" >"$outf"; else echo '<html>gateway</html>' >"$outf"; fi
      [[ -z "$wfmt" ]] || printf '%s' "$st"
    else
      [[ "$st" == 200 ]] || { echo "curl: (22) The requested URL returned error: $st" >&2; exit 22; }
      cat "$body"
    fi
  fi ;;
"POST /v1/hosts/host-1/workers/report")
  jq -c . "$data" >>"$MOCK_STATE/worker-reports"
  # As api_status calls it (-o, -w: the drain's `released`): release-status (default 200; 000: no
  # answer) and release-answer (default: moved to host-2 at the report's ownerEpoch + 1).
  # A migration's report (plan 5): mig-status-<event> and mig-answer-<event> in place of those.
  if [[ -n "$outf" ]]; then
    ev="$(jq -r '.event' "$data")"
    st=200; [[ ! -f "$MOCK_STATE/release-status" ]] || st="$(<"$MOCK_STATE/release-status")"
    [[ ! -f "$MOCK_STATE/mig-status-$ev" ]] || st="$(<"$MOCK_STATE/mig-status-$ev")"
    # wanted-next becomes the wanted answer at a `migrated` report (the control plane moved on meanwhile).
    [[ "$ev" != migrated || ! -f "$MOCK_STATE/wanted-next" ]] || mv -f "$MOCK_STATE/wanted-next" "$MOCK_STATE/wanted-answer"
    # wanted-failed becomes it at a `migrate_failed` (the control plane ended the attempt: no entry).
    [[ "$ev" != migrate_failed || ! -f "$MOCK_STATE/wanted-failed" ]] || mv -f "$MOCK_STATE/wanted-failed" "$MOCK_STATE/wanted-answer"
    [[ "$st" != 000 ]] || { echo 'curl: (28) Operation timed out' >&2; printf 000; exit 28; }
    if [[ -f "$MOCK_STATE/mig-answer-$ev" ]]; then cat "$MOCK_STATE/mig-answer-$ev" >"$outf"
    elif [[ -f "$MOCK_STATE/release-answer" ]]; then cat "$MOCK_STATE/release-answer" >"$outf"
    else jq -c '{moved: "host-2", ownerEpoch: (.ownerEpoch + 1)}' "$data" >"$outf"; fi
    printf '%s' "$st"
  else
    echo '{"recorded":"x"}'
  fi ;;
"POST /v1/hosts/host-1/distribution")
  # dist-status: the status to answer (default 200), with an unknown_build body for any other. As
  # api() calls it (-fsS, the body on stdout) or as api_status does (-o, -w).
  jq -c . "$data" >>"$MOCK_STATE/dist-reports"
  st=200; [[ ! -f "$MOCK_STATE/dist-status" ]] || st="$(<"$MOCK_STATE/dist-status")"
  if [[ -n "$outf" ]]; then
    if [[ "$st" == 200 ]]; then echo '{"recorded":"x"}' >"$outf"; else echo '{"error":"unknown_build"}' >"$outf"; fi
    [[ -z "$wfmt" ]] || printf '%s' "$st"
  else
    [[ "$st" == 200 ]] || { echo "curl: (22) The requested URL returned error: $st" >&2; exit 22; }
    echo '{"ok":true}'
  fi ;;
"POST /v1/hosts/host-1/workers/"*/token)
  # As the agent calls it (api_status): -o ANSWER -w '%{http_code}', no -f. Each request's worker goes
  # to token-requests. token-status: the status to answer (default 200; 000: no answer at all);
  # token-answer: the body (default: a token for the worker, issued now (its last part ends -<now>) and
# expiring 1000 s from now, or for another
  # status {"error":"forbidden"}).
  [[ -n "$outf" && -n "$wfmt" && " $* " != *" -fsS "* ]] || { echo 'curl: token requested without -o/-w' >&2; exit 2; }
  w="${path#/v1/hosts/host-1/workers/}"; w="${w%/token}"
  printf '%s\n' "$w" >>"$MOCK_STATE/token-requests"
  st=200; [[ ! -f "$MOCK_STATE/token-status" ]] || st="$(<"$MOCK_STATE/token-status")"
  [[ "$st" != 000 ]] || { echo 'curl: (7) Failed to connect' >&2; printf 000; exit 7; }
  if [[ -f "$MOCK_STATE/token-answer" ]]; then cat "$MOCK_STATE/token-answer" >"$outf"
  elif [[ "$st" == 200 ]]; then now="$(date +%s)"; printf '{"token":"eyJhbGciOiJFZERTQSJ9.eyJ3IjoiJXMifQ.sig-%s-%d","expiresAt":%d}' "$w" "$now" "$((now + 1000))" >"$outf"
  else echo '{"error":"forbidden"}' >"$outf"; fi
  printf '%s' "$st" ;;
"POST /v1/hosts/host-1/egress")
  # As the agent calls it: -o ANSWER -w '%{http_code}', no -f. egress-fail: no answer at all;
  # egress-status: answer with that status (400 with invalid_request, 404 not_found, else an error).
  [[ -n "$outf" && -n "$wfmt" && " $* " != *" -fsS "* ]] || { echo 'curl: egress posted without -o/-w' >&2; exit 2; }
  [[ ! -f "$MOCK_STATE/egress-fail" ]] || { echo 'curl: (7) Failed to connect' >&2; printf 000; exit 7; }
  [[ ! -f "$MOCK_STATE/egress-sleep" ]] || sleep "$(<"$MOCK_STATE/egress-sleep")"
  if [[ -f "$MOCK_STATE/egress-status" ]]; then
    st="$(<"$MOCK_STATE/egress-status")"
    case "$st" in
    400) echo '{"error":"invalid_request","message":"events and oversized must be arrays"}' >"$outf" ;;
    404) echo '{"error":"not_found"}' >"$outf" ;;
    *) echo '{"error":"redis_unavailable"}' >"$outf" ;;
    esac
    printf '%s' "$st"; exit 0
  fi
  cat "$data" >>"$MOCK_STATE/egress-posts"
  printf '{"accepted":%d,"refused":0,"capped":0,"invalid":0,"dropped":0,"cursor":%s}' \
    "$(jq '.events | length' "$data")" "$(jq .cursor "$data")" >"$outf"
  printf 200 ;;
*) echo "curl: (22) 404 $method $path" >&2; exit 22 ;;
esac
MOCK
# template-build.sh: logs its argv; writes the record and manifest template-build.sh would, or fails.
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
[[ -z "${MOCK_BUILD_FAIL:-}" ]] || { echo 'build-snapshot.sh: the --verify-command exited 91'; exit 1; }
spec="$1" id="$(jq -r .id "$1")" d="$(jq -r .image "$1")"; d="${d##*@sha256:}"; tag="${d:0:12}"
# --build-tag HEX12 takes the place of the digest's 12 hex in the names, as template-build.sh does.
args=("$@"); for ((i = 0; i < ${#args[@]}; i++)); do [[ "${args[$i]}" != --build-tag ]] || tag="${args[$((i + 1))]}"; done
name="$id-$tag"
mkdir -p "$SBX_SRV/snapshots/$name"
printf '{"hash_version":2,"hash":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","guest_ram_mb":1}' >"$SBX_SRV/snapshots/$name/manifest.json"
dd if=/dev/zero of="$SBX_SRV/snapshots/$name/memfile" bs=1 count=0 seek=1048576 2>/dev/null # 1 MiB, sparse
jq -n --arg n "$name" --arg id "$id" '{schema: "moca-sbx-template/1", id: $id, snapshot: $n, manifest_hash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}' \
  >"$SBX_SRV/templates/$name.json"
echo "==> built template $id"
MOCK
# systemctl: logs its argv; `is-active` answers from $MOCK_STATE/active-<unit>; `list-units` prints
# the active sbx-worker@ units as `--no-legend` does (the unit name first).
cat >"$TMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$MOCK_LOG"
case "$1" in
is-active) [[ -f "$MOCK_STATE/active-${!#}" ]] ;;
is-enabled) [[ -f "$MOCK_STATE/enabled-${!#}" ]] ;;
list-units)
  # --type=scope: the active scopes in $MOCK_STATE/scopes, as `--no-legend --plain` prints them.
  if [[ " $* " == *" --type=scope "* ]]; then cat "$MOCK_STATE/scopes" 2>/dev/null; exit 0; fi
  for f in "$MOCK_STATE"/active-sbx-worker@*.service; do
    [[ -e "$f" ]] || continue
    u="${f##*/}"; u="${u#active-}"
    printf '%s loaded active running worker\n' "$u"
  done
  ;;
# start-skipped-<unit>: the start succeeds and the unit stays inactive (its ExecCondition said no);
# start-exited-<unit>: it succeeds, ran, and the unit has exited already (inactive, conditions met).
start)
  [[ ! -f "$MOCK_STATE/fail-start-$2" ]] || exit 1
  [[ -f "$MOCK_STATE/start-skipped-$2" || -f "$MOCK_STATE/start-exited-$2" ]] || touch "$MOCK_STATE/active-$2" ;;
# show -p ConditionResult --value UNIT: no only for a start its conditions skipped.
show) if [[ "$*" == *ConditionResult* && -f "$MOCK_STATE/start-skipped-${!#}" ]]; then echo no; elif [[ "$*" == *ConditionResult* ]]; then echo yes; fi ;;
stop) [[ ! -f "$MOCK_STATE/fail-stop-$2" ]] || exit 1; rm -f "$MOCK_STATE/active-$2" ;;
esac
MOCK
# flock: util-linux on the hosts, absent on a developer's Mac. `flock -n FD` fails while
# $MOCK_STATE/locked exists, as a lock another run holds (or $MOCK_STATE/locked-FD, that fd's only).
cat >"$TMP/bin/flock" <<'MOCK'
#!/usr/bin/env bash
[[ ! -e "$MOCK_STATE/locked" && ! -e "$MOCK_STATE/locked-${!#}" ]]
MOCK
# install-host.sh: logs its argv. --uninstall removes the worker's env file, token file and agent
# manifest lines, as the real one does. --agent (step 3's interface) reads the worker from the record
# of --snapshot, keeps a copy of the token file and its mode as it found them, writes the
# `agent-installing` line (with $MOCK_STATE/install-refuse it refuses first, as a validation refusal,
# leaving everything as it found it), then, with $MOCK_STATE/install-fail (or install-fail-<id>, that
# worker's only), prints that file's text as its reason
# and the fixed rollback line and removes what it wrote (exit 1); otherwise writes the env file and the
# `agent-installed <id> <sha256 of worker-defaults.env>` line and starts the unit (--no-wait).
cat >"$TMP/bin/install-host" <<'MOCK'
#!/usr/bin/env bash
printf 'install-host %s\n' "$*" >>"$MOCK_LOG"
# install-reads-stdin: it reads all of its stdin first, as a script that prompts might.
[[ ! -f "$MOCK_STATE/install-reads-stdin" ]] || cat >/dev/null
m="$SBX_ENV_DIR/manifest"
drop_lines() { [[ -f "$m" ]] || return 0; { grep -vx -e "agent-installing $1" "$m" | grep -v "^agent-installed $1 " || true; } >"$m.tmp"; mv "$m.tmp" "$m"; }
if [[ "$1" == --uninstall ]]; then
  [[ -z "${MOCK_UNINSTALL_FAIL:-}" ]] || { echo '==> stopping'; echo 'install-host.sh: the unit would not stop' >&2; exit 1; }
  rm -f "$SBX_ENV_DIR/workers/$2.env" "$SBX_ENV_DIR/workers/$2.token"
  drop_lines "$2"
  exit 0
fi
[[ "$1" == --agent ]] || exit 0
args=("$@") snap='' tf='' bundle="$2"
for ((i = 0; i < ${#args[@]}; i++)); do
  [[ "${args[$i]}" != --snapshot ]] || snap="${args[$((i + 1))]}"
  [[ "${args[$i]}" != --token-file ]] || tf="${args[$((i + 1))]}"
done
id="$(jq -r .worker "$SBX_SRV/templates/$snap.json")"
# install-refuse: a refusal in validation, before the rollback trap: it writes and removes nothing.
if [[ -f "$MOCK_STATE/install-refuse" ]]; then
  echo "deploy/sbx/install-host.sh: $(<"$MOCK_STATE/install-refuse")" >&2
  exit 1
fi
cp "$tf" "$MOCK_STATE/installed-token-$id"
{ stat -c %a "$tf" 2>/dev/null || stat -f %Lp "$tf"; } >"$MOCK_STATE/installed-token-mode-$id"
drop_lines "$id"
printf 'agent-installing %s\n' "$id" >>"$m"
ff="$MOCK_STATE/install-fail"; [[ -f "$ff" ]] || ff="$MOCK_STATE/install-fail-$id"
if [[ -f "$ff" ]]; then
  echo '==> installing the worker'
  echo "deploy/sbx/install-host.sh: $(<"$ff")" >&2
  rm -f "$SBX_ENV_DIR/workers/$id.env" "$tf"; drop_lines "$id"
  echo "deploy/sbx/install-host.sh: the install of $id failed; everything it wrote for $id is removed (shared units kept)" >&2
  exit 1
fi
: >"$SBX_ENV_DIR/workers/$id.env"
printf 'agent-installed %s %s\n' "$id" "$({ sha256sum 2>/dev/null || shasum -a 256; } <"$bundle/worker-defaults.env" | cut -d' ' -f1)" >>"$m"
touch "$MOCK_STATE/active-sbx-worker@$id.service"
MOCK
# journalctl: logs its argv; answers -o json entries from $MOCK_STATE/journal (one JSON entry a line,
# each with __CURSOR), from --cursor or after --after-cursor when given. As journalctl (257) does: a
# cursor it cannot parse (here: one with no digit) is "Failed to seek to cursor" and exit 1; a
# well-formed one no entry has (vacuumed, or another machine's) falls back and prints every entry,
# exit 0. Without --all, a MESSAGE over 4096 bytes is printed null. With $MOCK_STATE/journal-forever,
# the next read that is not a --cursor check (the file is removed) never ends, as journalctl scanning
# a long journal does: `default` writes one entry over and over, SIGPIPE as inherited (ignored when
# the agent's parent ignores it, as systemd's IgnoreSIGPIPE=yes does: then a write to a closed pipe
# only fails, and it writes on); `ignore` the same, ignoring SIGPIPE itself (only the agent's time
# bound ends it); `silent` prints nothing. With $MOCK_STATE/journal-forever-check, a --cursor read
# (the cursor check) ignores SIGPIPE and never ends: `entry` prints the cursor's entry over and
# over, `silent` nothing; `killed` is killed (SIGTERM) before it prints anything. A read that never
# ends stops by itself after 45 s, so a test that fails leaves no endless process behind. Exits 1 if
# anything else is asked.
cat >"$TMP/bin/journalctl" <<'MOCK'
#!/usr/bin/env bash
printf 'journalctl %s\n' "$*" >>"$MOCK_LOG"
at='' after=''
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  [[ "${args[$i]}" == --after-cursor ]] && after="${args[$((i + 1))]}"
  [[ "${args[$i]}" == --cursor ]] && at="${args[$((i + 1))]}"
done
[[ " $* " == *" -u moca-egress.service -o json "* ]] || exit 1
full() { if [[ " $* " == *" --all "* ]]; then cat; else
  jq -c 'if (.MESSAGE | type) == "string" and (.MESSAGE | utf8bytelength) > 4096 then .MESSAGE = null else . end'; fi; }
c="${at:-$after}"
[[ -z "$c" || "$c" == *[0-9]* ]] || { echo 'Failed to seek to cursor: Invalid argument' >&2; exit 1; }
if [[ -f "$MOCK_STATE/journal-forever" && -z "$at" ]]; then
  mode="$(<"$MOCK_STATE/journal-forever")"; rm -f "$MOCK_STATE/journal-forever"
  [[ "$mode" != ignore ]] || trap '' PIPE
  [[ "$mode" != silent ]] || while ((SECONDS < 45)); do sleep 1; done
  l='{"__CURSOR":"cf1","__MONOTONIC_TIMESTAMP":"1","_BOOT_ID":"b1","MESSAGE":"moca-egress: serving 3 allowlist entries","_SYSTEMD_UNIT":"moca-egress.service"}'
  while ((SECONDS < 45)); do printf '%s\n' "$l" 2>/dev/null || true; done
  exit 0
fi
if [[ -f "$MOCK_STATE/journal-forever-check" && -n "$at" ]]; then
  [[ "$(<"$MOCK_STATE/journal-forever-check")" != killed ]] || kill -TERM $$
  trap '' PIPE
  if [[ "$(<"$MOCK_STATE/journal-forever-check")" == entry ]]; then
    l="$(grep -F "\"__CURSOR\":\"$at\"" "$MOCK_STATE/journal" | head -n 1)"
    while ((SECONDS < 45)); do printf '%s\n' "$l" 2>/dev/null || true; done
  fi
  while ((SECONDS < 45)); do sleep 1; done
  exit 0
fi
[[ -f "$MOCK_STATE/journal" ]] || exit 0
if [[ -z "$c" ]] || ! grep -qF "\"__CURSOR\":\"$c\"" "$MOCK_STATE/journal"; then cat "$MOCK_STATE/journal" | full "$@"
elif [[ -n "$at" ]]; then awk -v c="$c" 'index($0, "\"__CURSOR\":\"" c "\"") { seen = 1 } seen { print }' "$MOCK_STATE/journal" | full "$@"
else awk -v c="$c" 'seen { print } index($0, "\"__CURSOR\":\"" c "\"") { seen = 1 }' "$MOCK_STATE/journal" | full "$@"
fi
MOCK
# date: the real one, except `date +%s` answers $MOCK_NOW when it is set (the agent's clock, for the
# install back-off and token renewal).
cat >"$TMP/bin/date" <<'MOCK'
#!/usr/bin/env bash
if [[ -n "${MOCK_NOW:-}" && "$*" == +%s ]]; then echo "$MOCK_NOW"; else exec /bin/date "$@"; fi
MOCK
chmod +x "$TMP/bin/curl" "$TMP/bin/template-build" "$TMP/bin/systemctl" "$TMP/bin/flock" "$TMP/bin/journalctl" "$TMP/bin/install-host" "$TMP/bin/date"
cp "$TMP/bin/template-build" "$TMP/template-build.orig" # later sections replace the mock; the agent-install ones restore it
# sbx-shared-root.sh (host failover §6.7; SBX_SHARED_ROOT_SCRIPT below): each call's arguments go to
# shared-calls. check keeps its environment (shared-check-env), prints one line and exits
# $MOCK_STATE/shared-check-rc (default 0); with the fifo $MOCK_STATE/shared-check-stuck it first leaves
# a child that holds its output and blocks on that fifo until the test opens it (a probe stuck in D
# state on a dead mount). status prints $MOCK_STATE/shared-status (default ok since 1), or with
# shared-status-rc fails with it.
cat >"$TMP/bin/sbx-shared-root" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$MOCK_STATE/shared-calls"
case "$1" in
check)
  env | sort >"$MOCK_STATE/shared-check-env"
  [[ ! -p "$MOCK_STATE/shared-check-stuck" ]] || { exec 3<"$MOCK_STATE/shared-check-stuck"; echo 'the stuck probe ended'; } &
  echo '{"sharedRoot":"check","mock":true}'
  exit "$(cat "$MOCK_STATE/shared-check-rc" 2>/dev/null || echo 0)" ;;
status)
  [[ ! -f "$MOCK_STATE/shared-status-rc" ]] || { echo 'sbx-shared-root: status failed' >&2; exit "$(cat "$MOCK_STATE/shared-status-rc")"; }
  if [[ -f "$MOCK_STATE/shared-status" ]]; then cat "$MOCK_STATE/shared-status"; else echo '{"state":"ok","since":1}'; fi ;;
*) exit 2 ;;
esac
MOCK
# systemd-run: the agent runs the shared root's check in a scope of its own. Logs its argv to
# systemd-run-calls and runs what follows --, as --scope does (in this process, its environment kept).
cat >"$TMP/bin/systemd-run" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$MOCK_STATE/systemd-run-calls"
while (($#)) && [[ "$1" != -- ]]; do shift; done
shift
exec "$@"
MOCK
chmod +x "$TMP/bin/sbx-shared-root" "$TMP/bin/systemd-run"
# The shared root's state directory (the agent keeps its held-line memory and its no-scope warning there).
export SBX_SHARED_ROOT_SCRIPT="$TMP/bin/sbx-shared-root" SBX_SHARED_STATE="$TMP/shared-state"
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
mkdir -p "$TMP/workers"
: >"$TMP/kernel"
(umask 077 && printf '%s' "$TOKEN" >"$TMP/token")
export PATH="$TMP/bin:$PATH" MOCK_LOG="$TMP/log" MOCK_STATE="$TMP/state" MOCK_TOKEN_FILE="$TMP/token" MOCK_GATE="$GATE"
export SBX_API_URL=https://cp.example.invalid SBX_HOST_ID=host-1 SBX_HOST_TOKEN_FILE="$TMP/token" SBX_KERNEL="$TMP/kernel"
export SBX_SRV="$TMP/srv" SBX_ENV_DIR="$TMP" SBX_TEMPLATE_BUILD="$TMP/bin/template-build" SBX_DISK_FLOOR_GB=0
export SBX_INSTALL_HOST="$TMP/bin/install-host" SBX_UNIT_DIR="$TMP/units"
# The system root /proc and /sys/fs/cgroup are read from: a host of 16 GiB, 12 free.
SYS="$TMP/sys"
mkdir -p "$SYS/proc/pressure" "$SYS/sys/fs/cgroup/sbx.slice"
printf 'MemTotal:       16777216 kB\nMemFree:         1000000 kB\nMemAvailable:   12582912 kB\n' >"$SYS/proc/meminfo"
printf 'some avg10=0.50 avg60=0.20 avg300=0.10 total=1234\nfull avg10=0.25 avg60=0.10 avg300=0.05 total=567\n' >"$SYS/proc/pressure/memory"
export SBX_SYS_ROOT="$SYS"
# snapfiles DIR MIB [BYTES]: a snapshot's manifest (guest_ram_mb MIB) and a sparse memfile of BYTES
# (default MIB x 1 MiB), as build-snapshot.sh leaves them.
snapfiles() {
  mkdir -p "$1"
  printf '{"hash_version":2,"guest_ram_mb":%s}' "$2" >"$1/manifest.json"
  dd if=/dev/zero of="$1/memfile" bs=1 count=0 seek="${3:-$(($2 * 1048576))}" 2>/dev/null
}

job() { # job [GATE_SHA]: the claim answer, one build of the worked example
  jq -n --arg d "$DIGEST" --arg g "${1:-}" '{builds: [{template: "django-django-11133", build: "b-0123456789abcdef0123456789",
    image: ("images/moca-microvm@sha256:" + $d),
    spec: {id: "django-django-11133", image: ("images/moca-microvm@sha256:" + $d), guest_ram_mb: 4096}}
    + (if $g == "" then {} else {gateRecord: ("/v1/hosts/host-1/blobs/sha256:" + $g)} end)]}' >"$TMP/state/claim-answer"
}
run() { : >"$MOCK_LOG"; rm -f "$TMP/state/POST_"*; bash "$A" --once >"$TMP/out" 2>&1; }

# 1. A good build: claimed, built, reported with both files; the token only in a header file.
job "$GATE_SHA"
run || fail 'a good poll failed'
grep -q '"agent":"summary","claimed":1,"built":1,"failed":0,"started":0,"stopped":0,"removed":0,"errors":0' "$TMP/out" || fail 'summary'
R="$TMP/state/POST_v1_hosts_host-1_builds_b-0123456789abcdef0123456789_report"
jq -e '.event == "built" and (.templateRecord | fromjson | .manifest_hash == "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")
  and (.manifest | fromjson | .hash_version == 2)' "$R" >/dev/null || fail 'the built report does not carry T and S as files'
grep -q -- "--gate-record $TMP" "$MOCK_LOG" || grep -q -- '--gate-record /' "$MOCK_LOG" || fail 'the build was not given its gate record'
grep -q -- "$TOKEN" "$MOCK_LOG" "$TMP/out" && fail 'the token reached argv or output'
jq -e '.limits.diskFloorGb == 0 and .limits.agentInstall == false and (.holds | length) == 0 and (has("registrySha256") | not)' "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null || fail 'inventory'
pass 'a claimed build is built and reported built with its template record and manifest; the token stays in a 0600 header file'

# The inventory's version field: the moca commit the agent IS. The test runs the agent
# from this repository, so with a git checkout the field is a sha; a tree exported
# without .git (or a deployed host whose $SBX_SRV/src is not a checkout) omits the
# field, and the control plane treats a non-sha value as absent (host-handlers.ts).
# Both outcomes pass here; only a non-sha VALUE would fail.
# if/else, not `or`: jq evaluates the left arm first, and `.version | test(...)`
# RAISES on a null field (an absent version) before the right arm's
# has("version") | not could save it -- the assertion errored instead of
# passing in exactly the no-git case it was written to cover.
jq -e 'if has("version") then (.version | test("^[0-9a-f]{7,40}$")) else true end' "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null ||
  fail 'the inventory version is neither a sha nor absent'
pass 'the inventory reports the agent checkout as its version (or omits it without a git checkout)'

# 2. The next poll's inventory names the snapshot it now holds.
job ''
printf '{"builds":[]}' >"$TMP/state/claim-answer"
run || fail 'second poll'
jq -e '.holds == [{template: "django-django-11133", manifestHash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", running: false}]' "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null ||
  fail 'the inventory does not name the held snapshot'
pass 'the inventory names the snapshots held, by manifest hash'

# 3. A failed build is reported failed, with template-build.sh's exit and last line.
job ''
MOCK_BUILD_FAIL=1 run || fail 'a failing build failed the poll'
jq -e '.event == "failed" and (.message | test("^probe_failed: template-build.sh exit 1: build-snapshot.sh: the --verify-command exited 91"))' "$R" >/dev/null ||
  fail 'the failure report'
grep -q '"failed":1' "$TMP/out" || fail 'summary of a failure'
pass 'a failed build is reported failed with its exit and last line'

# 3b. Egress credentials (#923): with install-host.sh's credentials drop-in present, a spec with
# egress true is built with --egress-ca and the host's CA; without the drop-in, or for a spec
# without egress, it is not; credentials on with no CA file fail the build, never build it.
eg_job() { # eg_job true|false: the worked example's build, with that egress
  jq -n --arg d "$DIGEST" --argjson e "$1" '{builds: [{template: "django-django-11133", build: "b-0123456789abcdef0123456789",
    image: ("images/moca-microvm@sha256:" + $d),
    spec: {id: "django-django-11133", image: ("images/moca-microvm@sha256:" + $d), guest_ram_mb: 4096, egress: $e}}]}' >"$TMP/state/claim-answer"
}
DROPIN="$TMP/units/moca-egress.service.d/sbx-credentials.conf"
rm -rf "$TMP/units" "$TMP/egress"
eg_job true
run || fail 'an egress build with credentials off failed'
grep -q -- '--egress-ca' "$MOCK_LOG" && fail 'credentials off, yet the build got --egress-ca'
mkdir -p "$(dirname "$DROPIN")" "$TMP/egress"
: >"$DROPIN"
printf 'ca\n' >"$TMP/egress/ca.crt"
eg_job true
run || fail 'an egress build with credentials on failed'
grep -q -- "^build .* --egress-ca $TMP/egress/ca.crt" "$MOCK_LOG" || fail 'credentials on, yet the egress build did not get --egress-ca with the host CA'
grep -q '"built":1' "$TMP/out" || fail 'the egress build with the CA was not built'
eg_job false
run || fail 'a no-egress build with credentials on failed'
grep -q -- '--egress-ca' "$MOCK_LOG" && fail 'a spec without egress got --egress-ca'
rm -f "$TMP/egress/ca.crt"
eg_job true
run || fail 'the poll with credentials on and no CA failed'
grep -q '^build ' "$MOCK_LOG" && fail 'built with credentials on and no CA'
jq -e '.event == "failed" and .step == "egress" and (.message | test("^agent_error: egress credentials are on but the host has no CA"))' "$R" >/dev/null ||
  fail 'credentials on with no CA was not reported failed with the reason'
rm -rf "$TMP/units" "$TMP/egress"
pass 'egress credentials on: an egress spec is built with --egress-ca and the host CA, a spec without egress is not; no CA fails the build'
# The agent's drop-in and CA paths are install-host.sh's own (its egress_dropin, and
# EGRESS_CRED_DIR's ca.crt, which check_snapshot_ca reads): the same strings for the same
# SBX_UNIT_DIR and SBX_ENV_DIR, so a rename in one cannot silently break the other.
eg_paths() { # eg_paths SCRIPT: the drop-in and CA paths SCRIPT's own one-line functions render
  (
    SBX_UNIT_DIR=/units SBX_ENV_DIR=/env
    eval "$(grep -E '^(egress_dropin|EGRESS_CRED_DIR|egress_ca)\(\) \{' "$1")"
    egress_dropin
    echo
    if declare -F egress_ca >/dev/null; then egress_ca; else printf '%s/ca.crt' "$(EGRESS_CRED_DIR)"; fi
  )
}
IH="$SRC/deploy/sbx/install-host.sh"
[[ -n "$(eg_paths "$IH")" && "$(eg_paths "$A")" == "$(eg_paths "$IH")" ]] ||
  fail "the agent's drop-in and CA paths differ from install-host.sh's: $(eg_paths "$A" | tr '\n' ' ') vs $(eg_paths "$IH" | tr '\n' ' ')"
grep -q 'crt="$(EGRESS_CRED_DIR)/ca.crt"' "$IH" || fail "install-host.sh's CA check no longer reads EGRESS_CRED_DIR/ca.crt"
[[ "$(grep -E "^PLAIN_PATH_RE=" "$A" | cut -d' ' -f1)" == "$(grep -E "^PLAIN_PATH_RE=" "$IH")" ]] ||
  fail "the agent's PLAIN_PATH_RE (for SBX_UNIT_DIR) differs from install-host.sh's"
pass "the agent's egress drop-in and CA paths are install-host.sh's"

# 4. A gate record whose bytes do not hash to its name is not built with.
job "$(printf 'b%.0s' {1..64})"
run || fail 'poll with a bad gate record'
grep -q '^build ' "$MOCK_LOG" && fail 'built with a gate record that does not match its digest'
grep -q 'does not match its digest' "$TMP/out" || fail 'the mismatch was not reported'
jq -e '.event == "failed" and .step == "gate" and .message == "agent_error: the gate record does not match its digest"' "$R" >/dev/null ||
  fail 'the claimed build was not reported failed on a gate digest mismatch'
grep -q '"agent":"summary","claimed":1,"built":0,"failed":1,"started":0,"stopped":0,"removed":0,"errors":0' "$TMP/out" || fail 'summary of a gate mismatch'
pass 'a gate record is checked against its digest before any build, and the claimed build reported failed'

# 5. Below the disk floor, nothing is claimed.
job ''
SBX_DISK_FLOOR_GB=999999999 run || fail 'poll below the floor'
grep -q 'builds/claim' "$MOCK_LOG" && fail 'claimed below the disk floor'
grep -q 'below the floor' "$TMP/out" || fail 'the floor skip was not said'
pass 'no build is claimed below the disk floor'

# 6. Its own settings, refused (exit 2) before any call.
for bad in 'SBX_HOST_ID=HOST-1' 'SBX_API_URL=http://cp.example.invalid' 'SBX_BUILD_CONCURRENCY=9' 'SBX_DISK_FLOOR_GB=060' \
  'SBX_UNIT_DIR=units' 'SBX_UNIT_DIR=/etc/systemd/system ' 'SBX_UNIT_DIR=/etc/systemd/system/'; do
  : >"$MOCK_LOG"
  rc=0; env "$bad" bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted $bad (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $bad"
done
chmod 0644 "$TMP/token"
rc=0; bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
if [[ "$rc" != 2 ]] || ! grep -q 'mode 0600' "$TMP/out"; then fail 'accepted a token file readable by others'; fi
chmod 0600 "$TMP/token"
rc=0; bash "$A" >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 2 ]] || fail 'ran without --once'
pass 'refuses a bad host id, a non-https URL, a bad concurrency or floor, a unit dir that is not a plain absolute path, a shared token file, and no --once, before calling anything'
# BUILD_VM_MEMORY_BOUND (#1320): build-snapshot.sh's values only, refused at the start rather than by
# each build.
for bad in 'BUILD_VM_MEMORY_BOUND=yes' 'BUILD_VM_MEMORY_BOUND=Required' 'BUILD_VM_MEMORY_BOUND=required '; do
  : >"$MOCK_LOG"
  rc=0; env "$bad" bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted $bad (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $bad"
  grep -q 'BUILD_VM_MEMORY_BOUND must be empty, auto, required or off' "$TMP/out" || fail "the refusal of $bad does not say why: $(cat "$TMP/out")"
done
pass 'refuses a BUILD_VM_MEMORY_BOUND other than empty, auto, required or off, before calling anything'

# 7. Nothing that names where an image lives leaves the host (a private registry's host carries its
#    account). A failure whose last line names one is reported redacted, the log upload too; the
#    full log stays on the host.
job ''
LEAK="build-rootfs.sh: could not pull 123456789012.registry.internal.example/images/moca-microvm@sha256:$DIGEST. Re-run"
cat >"$TMP/bin/template-build" <<MOCK
#!/usr/bin/env bash
printf 'build %s\\n' "\$*" >>"\$MOCK_LOG"
echo 'pulling from https://123456789012.registry.internal.example/v2/ at 10.1.2.3'
echo "$LEAK"
exit 1
MOCK
chmod +x "$TMP/bin/template-build"
run || fail 'the leaking poll failed'
for f in "$R" "$TMP/state/POST_v1_hosts_host-1_builds_b-0123456789abcdef0123456789_log"; do
  ! grep -qE 'internal\.example|123456789012|10\.1\.2\.3|https://' "$f" || fail "a registry host, account, IP or URL left the host in $(basename "$f")"
done
jq -e '.message | test("<registry>/images/moca-microvm@sha256:")' "$R" >/dev/null || fail 'the redacted reason lost the image path'
jq -e '.message | startswith("pull_failed: ")' "$R" >/dev/null || fail 'the reason does not lead with the pull_failed code'
grep -q 'internal.example' "$TMP/srv/agent-logs/b-0123456789abcdef0123456789.log" || fail 'the full log was not kept on the host'
[[ "$(stat -c %a "$TMP/srv/agent-logs" 2>/dev/null || stat -f %Lp "$TMP/srv/agent-logs")" == 700 ]] || fail 'agent-logs is not 0700'
pass 'a failed build reports redacted text only (no registry host, account, IP or URL); the full log stays on the host, root-only'

# 8. With SBX_REGISTRY set, no build is claimed until the registry login exists.
job ''
: >"$MOCK_LOG"
SBX_REGISTRY=reg.example.invalid REGISTRY_AUTH_FILE="$TMP/auth.json" bash "$A" --once >"$TMP/out" 2>&1 || fail 'no-login poll failed'
grep -q 'builds/claim' "$MOCK_LOG" && fail 'claimed a build with no registry login'
grep -q 'no registry login' "$TMP/out" || fail 'the skip does not say why'
printf '{"auths":{"reg.example.invalid":{"auth":"x"}}}' >"$TMP/auth.json"
: >"$MOCK_LOG"
SBX_REGISTRY=reg.example.invalid REGISTRY_AUTH_FILE="$TMP/auth.json" bash "$A" --once >"$TMP/out" 2>&1 || fail 'logged-in poll failed'
grep -q 'builds/claim' "$MOCK_LOG" || fail 'did not claim with a registry login'
! grep -q 'reg.example.invalid' "$TMP/out" || fail 'the registry host reached the output'
# The inventory carries the registry's hash, so the control plane can recognise an image written
# with this host (#1141), and never the name itself.
INV_REG="$TMP/state/POST_v1_hosts_host-1_inventory"
jq -e --arg h "$(printf 'reg.example.invalid' | sha256sum | cut -d' ' -f1)" '.registrySha256 == $h' "$INV_REG" >/dev/null ||
  fail 'the inventory does not carry the registry hash'
! grep -q 'reg.example.invalid' "$INV_REG" || fail 'the registry name reached the inventory'
pass 'with SBX_REGISTRY, claims wait for a login in REGISTRY_AUTH_FILE, and the host is never printed'
pass 'the inventory reports the registry by hash, never by name'
# SBX_AGENT_REPORT_REGISTRY (#1215): unset, empty or 1 reports the hash; 0 leaves it out, and
# nothing else about SBX_REGISTRY changes (the login gate holds, the build still gets --registry).
REG_H="$(printf 'reg.example.invalid' | sha256sum | cut -d' ' -f1)"
for v in 1 ''; do
  : >"$MOCK_LOG"
  rm -f "$INV_REG"
  SBX_AGENT_REPORT_REGISTRY="$v" SBX_REGISTRY=reg.example.invalid REGISTRY_AUTH_FILE="$TMP/auth.json" bash "$A" --once >"$TMP/out" 2>&1 ||
    fail "the SBX_AGENT_REPORT_REGISTRY='$v' poll failed"
  jq -e --arg h "$REG_H" '.registrySha256 == $h' "$INV_REG" >/dev/null || fail "SBX_AGENT_REPORT_REGISTRY='$v' left the registry hash out"
done
: >"$MOCK_LOG"
rm -f "$INV_REG"
SBX_AGENT_REPORT_REGISTRY=0 SBX_REGISTRY=reg.example.invalid REGISTRY_AUTH_FILE="$TMP/auth.json" bash "$A" --once >"$TMP/out" 2>&1 ||
  fail 'the SBX_AGENT_REPORT_REGISTRY=0 poll failed'
[[ -s "$INV_REG" ]] || fail 'SBX_AGENT_REPORT_REGISTRY=0 sent no inventory'
jq -e 'has("registrySha256") | not' "$INV_REG" >/dev/null || fail 'SBX_AGENT_REPORT_REGISTRY=0 still reported registrySha256'
! grep -q 'reg.example.invalid' "$INV_REG" || fail 'the registry name reached the inventory'
grep -q 'builds/claim' "$MOCK_LOG" || fail 'SBX_AGENT_REPORT_REGISTRY=0 changed the claim'
grep -q -- '--registry reg.example.invalid' "$MOCK_LOG" || fail 'SBX_AGENT_REPORT_REGISTRY=0 dropped --registry from the build'
rm -f "$TMP/auth.json.off"; mv "$TMP/auth.json" "$TMP/auth.json.off"
: >"$MOCK_LOG"
SBX_AGENT_REPORT_REGISTRY=0 SBX_REGISTRY=reg.example.invalid REGISTRY_AUTH_FILE="$TMP/auth.json" bash "$A" --once >"$TMP/out" 2>&1 ||
  fail 'the SBX_AGENT_REPORT_REGISTRY=0 no-login poll failed'
grep -q 'builds/claim' "$MOCK_LOG" && fail 'SBX_AGENT_REPORT_REGISTRY=0 claimed a build with no registry login'
mv "$TMP/auth.json.off" "$TMP/auth.json"
# A value other than 0 or 1 is refused at start (rc 2), before any call.
for bad in 2 yes true ' 1'; do
  : >"$MOCK_LOG"
  rc=0; SBX_AGENT_REPORT_REGISTRY="$bad" SBX_REGISTRY=reg.example.invalid REGISTRY_AUTH_FILE="$TMP/auth.json" bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted SBX_AGENT_REPORT_REGISTRY='$bad' (rc $rc)"
  grep -q 'SBX_AGENT_REPORT_REGISTRY must be 0' "$TMP/out" || fail "the SBX_AGENT_REPORT_REGISTRY='$bad' refusal does not name the setting"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing SBX_AGENT_REPORT_REGISTRY='$bad'"
done
pass 'SBX_AGENT_REPORT_REGISTRY: unset, empty or 1 reports registrySha256; 0 leaves it out (the login gate and --registry unchanged); other values refused at start'

# 9. SBX_REGISTRY is redacted exactly, whatever its shape (a bare name with an
#    uncommon suffix passed the patterns), and a built report whose template record or manifest
#    names it is not sent (T and S go byte for byte, so they cannot be masked).
reg_run() {
  : >"$MOCK_LOG"
  rm -f "$TMP/state/POST_"*
  SBX_REGISTRY=reg.internal REGISTRY_AUTH_FILE="$TMP/auth.json" bash "$A" --once >"$TMP/out" 2>&1
}
printf '{"auths":{"reg.internal":{"auth":"x"}}}' >"$TMP/auth.json"
job ''
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
echo 'build-rootfs.sh: could not pull reg.internal images/moca-microvm'
exit 1
MOCK
chmod +x "$TMP/bin/template-build"
reg_run || fail 'bare-host poll failed'
! grep -q 'reg\.internal' "$R" || fail 'a bare registry host with an uncommon suffix left the host in the reason'
jq -e '.message | test("<registry>")' "$R" >/dev/null || fail 'the registry was not marked redacted'
job ''
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
id="$(jq -r .id "$1")" d="$(jq -r .image "$1")"; d="${d##*@sha256:}"; name="$id-${d:0:12}"
mkdir -p "$SBX_SRV/snapshots/$name"
printf '{"hash_version":2,"hash":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}' >"$SBX_SRV/snapshots/$name/manifest.json"
jq -n --arg n "$name" --arg id "$id" '{schema: "moca-sbx-template/1", id: $id, snapshot: $n, image: "reg.internal/images/x@sha256:00"}' \
  >"$SBX_SRV/templates/$name.json"
MOCK
chmod +x "$TMP/bin/template-build"
reg_run || fail 'leaking-record poll failed'
jq -e '.event == "failed" and (.message | startswith("leak_refused: "))' "$R" >/dev/null || fail 'a record naming the registry was not refused'
! grep -q 'reg\.internal' "$R" || fail 'the refusal names the registry'
grep -q '"templateRecord"' "$R" && fail 'the template record was sent'
pass 'SBX_REGISTRY is redacted exactly, and a template record naming it is never reported'

# 10. The failure report's step comes from its code: `probe` for a probe failure.
job ''
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
echo 'build-snapshot.sh: the --verify-command exited 91'
exit 1
MOCK
chmod +x "$TMP/bin/template-build"
run || fail 'the probe-failure poll failed'
jq -e '.event == "failed" and .step == "probe" and (.message | startswith("probe_failed: "))' "$R" >/dev/null ||
  fail 'a probe failure is not reported with step probe'
pass 'reports a probe failure with step probe, beside its code'

# 10b. The light image check's refusal (#1224) is image_refused at step image, even when its reason
#      names words the pull and spec cases match.
job ''
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
echo 'deploy/sbx/template-onboarding/template-build.sh: the image is refused: its /etc/hosts must map localhost (the pull was not denied; the spec is fine)'
exit 1
MOCK
chmod +x "$TMP/bin/template-build"
run || fail 'the image-refusal poll failed'
jq -e '.event == "failed" and .step == "image" and (.message | startswith("image_refused: "))' "$R" >/dev/null ||
  fail "an image refusal is not reported as image_refused at step image: $(cat "$R")"
pass 'reports the light image check refusal as image_refused at step image, ahead of the pull and spec codes'

# 10c. build-snapshot.sh's BUILD_VM_MEMORY_BOUND=required refusal (#1320) is bound_refused at step
#      bound, even when its reason names words the generic cases match; the setting reaches the build
#      as the agent has it.
job ''
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
printf 'build-env BUILD_VM_MEMORY_BOUND=%s\n' "${BUILD_VM_MEMORY_BOUND-unset}" >>"$MOCK_LOG"
echo 'build-snapshot.sh: BUILD_VM_MEMORY_BOUND=required, but the build VMs cannot be bounded: systemd-run cannot start a delegated scope in sbx.slice: the spec must not be pulled; probe exited'
exit 1
MOCK
chmod +x "$TMP/bin/template-build"
: >"$MOCK_LOG"; rm -f "$TMP/state/POST_"*
BUILD_VM_MEMORY_BOUND=required bash "$A" --once >"$TMP/out" 2>&1 || fail 'the bound-refusal poll failed'
jq -e '.event == "failed" and .step == "bound" and (.message | startswith("bound_refused: template-build.sh exit 1: build-snapshot.sh: BUILD_VM_MEMORY_BOUND=required, but"))' "$R" >/dev/null ||
  fail "a bound refusal is not reported as bound_refused at step bound: $(cat "$R")"
grep -q '"agent":"failed".*"step":"bound","code":"bound_refused"' "$TMP/out" || fail "the failed line does not carry the bound code: $(cat "$TMP/out")"
grep -qxF 'build-env BUILD_VM_MEMORY_BOUND=required' "$MOCK_LOG" || fail "BUILD_VM_MEMORY_BOUND did not reach the build: $(grep build-env "$MOCK_LOG")"
pass 'reports build-snapshot.sh'"'"'s BUILD_VM_MEMORY_BOUND=required refusal as bound_refused at step bound, ahead of the generic codes; the setting reaches the build'

# 11. A build that dies with no output (killed, out of memory) is still reported failed, and the
#     poll goes on to its summary (an empty log once ended the whole run under errexit).
job ''
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
printf '\n\n'
exit 137
MOCK
chmod +x "$TMP/bin/template-build"
run || fail 'a build with an empty log failed the poll'
jq -e '.event == "failed" and .step == "build" and (.message | startswith("build_failed: template-build.sh exit 137"))' "$R" >/dev/null ||
  fail 'a build with an empty log is not reported failed'
grep -q '"agent":"summary","claimed":1,"built":0,"failed":1,"started":0,"stopped":0,"removed":0,"errors":0' "$TMP/out" || fail 'no summary after an empty build log'
pass 'a build that dies with no output is reported failed, and the poll ends with its summary'

# 12. Every way out short of `built` after a claim reports the build failed (agent_error), so it
#     does not stay `building`: a gate record that cannot be fetched, a build that wrote no template
#     record, and one whose record is not JSON.
job "$GATE_SHA"
sed 's#"GET /v1/hosts/host-1/blobs/"\*)#"GET /v1/hosts/host-1/blobs/none")#' "$TMP/bin/curl" >"$TMP/bin/curl.noblob"
cp "$TMP/bin/curl" "$TMP/curl.keep"
mv "$TMP/bin/curl.noblob" "$TMP/bin/curl" && chmod +x "$TMP/bin/curl"
run || fail 'a poll whose gate fetch failed'
cp "$TMP/curl.keep" "$TMP/bin/curl"
grep -q '^build ' "$MOCK_LOG" && fail 'built without its gate record'
jq -e '.event == "failed" and .step == "gate" and .message == "agent_error: the gate record fetch failed"' "$R" >/dev/null ||
  fail 'a failed gate fetch was not reported failed'
job ''
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
rm -f "$SBX_SRV"/templates/*.json
exit 0
MOCK
chmod +x "$TMP/bin/template-build"
run || fail 'a poll whose build wrote no record'
jq -e '.event == "failed" and .step == "report" and .message == "agent_error: template-build.sh wrote no template record"' "$R" >/dev/null ||
  fail 'a build with no template record was not reported failed'
cat >"$TMP/bin/template-build" <<'MOCK'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$MOCK_LOG"
id="$(jq -r .id "$1")" d="$(jq -r .image "$1")"; d="${d##*@sha256:}"
printf 'not json' >"$SBX_SRV/templates/$id-${d:0:12}.json"
MOCK
chmod +x "$TMP/bin/template-build"
run || fail 'a poll whose record is not JSON ended early'
jq -e '.event == "failed" and .message == "agent_error: the template record names no snapshot"' "$R" >/dev/null ||
  fail 'a build with a record that is not JSON was not reported failed'
grep -q '"agent":"summary","claimed":1,"built":0,"failed":1,"started":0,"stopped":0,"removed":0,"errors":0' "$TMP/out" || fail 'no summary after a record that is not JSON'
rm -f "$TMP/srv/templates/"*.json
pass 'a claimed build is reported failed (agent_error) on a failed gate fetch, a missing record, or a record that is not JSON'

# 13. Activation: start a wanted, installed worker and report attached; refuse one not installed;
#     stop one no longer wanted and report detached; never start a malformed worker id.
job ''
printf '{"builds":[]}' >"$TMP/state/claim-answer"
: >"$TMP/workers/sbx_t1.env"
printf '{"run":[{"worker":"sbx_t1","buildId":"sha256:1"},{"worker":"sbx_t2","buildId":"sha256:2"}],"stop":[]}' >"$TMP/state/wanted-answer"
run || fail 'activation poll'
grep -q 'systemctl start sbx-worker@sbx_t1.service' "$MOCK_LOG" || fail 'did not start the wanted, installed worker'
grep -q 'systemctl start sbx-worker@sbx_t2.service' "$MOCK_LOG" && fail 'started a worker that is not installed'
grep -q '"started":1' "$TMP/out" || fail 'the start is not in the summary'
grep -q '"agent":"refused","worker":"sbx_t2"' "$TMP/out" || fail 'the refusal is not said'
W="$TMP/state/POST_v1_hosts_host-1_workers_report"
jq -e '.event == "refused" and .buildId == "sha256:2" and (.reason | test("not installed"))' "$W" >/dev/null ||
  fail 'the refusal was not reported to the control plane'
jq -e '.code == "not_installed"' "$W" >/dev/null || fail 'the not-installed refusal has no code'
: >"$MOCK_LOG"
run || fail 'a second activation poll'
grep -q 'systemctl start sbx-worker@sbx_t1.service' "$MOCK_LOG" && fail 'started a worker whose unit is already active'
printf '{"run":[],"stop":[{"worker":"sbx_t1","buildId":"sha256:1"}]}' >"$TMP/state/wanted-answer"
run || fail 'stop poll'
grep -q 'systemctl stop sbx-worker@sbx_t1.service' "$MOCK_LOG" || fail 'did not stop the unwanted worker'
jq -e '.event == "detached" and .buildId == "sha256:1"' "$W" >/dev/null || fail 'detach not reported'
grep -q '"stopped":1' "$TMP/out" || fail 'the stop is not in the summary'
# The inventory says which held builds' worker units run: a record whose worker's unit is active.
jq -n '{schema: "moca-sbx-template/1", id: "t1", worker: "sbx_t1", snapshot: "t1-x", manifest_hash: "sha256:1111111111111111111111111111111111111111111111111111111111111111"}' \
  >"$SBX_SRV/templates/t1-x.json"
printf '{"run":[{"worker":"sbx_t1","buildId":"sha256:1"}],"stop":[]}' >"$TMP/state/wanted-answer"
run || fail 'restart poll'
run || fail 'running-inventory poll'
jq -e '.holds | map(select(.template == "t1")) == [{template: "t1", manifestHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111", running: true}]' \
  "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null || fail 'the inventory does not say the running worker runs'
# Stops come before starts, so a freed slot is free before a start takes it.
printf '{"run":[{"worker":"sbx_t2","buildId":"sha256:2"}],"stop":[{"worker":"sbx_t1","buildId":"sha256:1"}]}' >"$TMP/state/wanted-answer"
: >"$TMP/workers/sbx_t2.env"; : >"$MOCK_LOG"
run || fail 'stop-and-start poll'
[[ "$(grep -E 'systemctl (start|stop) ' "$MOCK_LOG" | cut -d' ' -f2 | tr '\n' ' ')" == 'stop start ' ]] || fail 'did not stop before starting'
rm -f "$TMP/workers/sbx_t2.env" "$SBX_SRV/templates/t1-x.json" "$TMP/state/active-sbx-worker@sbx_t2.service"
printf '{"run":[{"worker":"../x","buildId":"sha256:1"}],"stop":[]}' >"$TMP/state/wanted-answer"
run || fail 'malformed wanted poll'
grep -q 'systemctl start' "$MOCK_LOG" && fail 'started a malformed worker id'
grep -q 'a wanted worker id is malformed' "$TMP/out" || fail 'the malformed id was not said'
printf '{"run":"x"}' >"$TMP/state/wanted-answer"
run || fail 'malformed wanted state'
grep -q 'wanted state malformed' "$TMP/out" || fail 'a malformed wanted state was not said'
# A start that fails is reported refused, with the start_failed code.
: >"$TMP/workers/sbx_t3.env"; : >"$TMP/state/fail-start-sbx-worker@sbx_t3.service"
printf '{"run":[{"worker":"sbx_t3","buildId":"sha256:3"}],"stop":[]}' >"$TMP/state/wanted-answer"
run || fail 'failed-start poll'
jq -e '.event == "refused" and .buildId == "sha256:3" and .code == "start_failed" and (.reason | test("start .* failed"))' "$W" >/dev/null ||
  fail "the failed start was not reported refused with start_failed: $(cat "$W" 2>/dev/null)"
grep -q '"agent":"error","why":"start sbx-worker@sbx_t3.service failed"' "$TMP/out" || fail 'the failed start is not an error line'
rm -f "$TMP/workers/sbx_t3.env" "$TMP/state/fail-start-sbx-worker@sbx_t3.service"
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'starts wanted installed workers (attached), refuses uninstalled ones (not_installed), reports a failed start (start_failed), stops unwanted ones (detached), refuses a malformed id'

# 14. --wanted-only: the inventory and the wanted state, never a claim or a build; the lock keeps it
#     and a build poll from applying the wanted state at once; usage refused otherwise.
job ''
: >"$TMP/workers/sbx_t2.env"
printf '{"run":[{"worker":"sbx_t2","buildId":"sha256:2"}],"stop":[]}' >"$TMP/state/wanted-answer"
: >"$MOCK_LOG"; rm -f "$TMP/state/POST_"* "$TMP/state/active-sbx-worker@sbx_t2.service"
bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'the wanted-only run failed'
grep -q 'builds/claim' "$MOCK_LOG" && fail 'the wanted-only run claimed a build'
grep -q '^build ' "$MOCK_LOG" && fail 'the wanted-only run built'
grep -q 'hosts/host-1/inventory' "$MOCK_LOG" || fail 'the wanted-only run did not report the inventory'
grep -q 'systemctl start sbx-worker@sbx_t2.service' "$MOCK_LOG" || fail 'the wanted-only run did not start the wanted worker'
grep -q '"agent":"summary","claimed":0,"built":0,"failed":0,"started":1,"stopped":0,"removed":0,"errors":0' "$TMP/out" || fail 'the wanted-only summary'
rm -f "$TMP/state/active-sbx-worker@sbx_t2.service"; touch "$TMP/state/locked"; : >"$MOCK_LOG"
bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'the locked run failed'
grep -q 'systemctl start' "$MOCK_LOG" && fail 'started a worker while another run held the lock'
grep -q 'another run is applying the wanted state' "$TMP/out" || fail 'the lock skip does not say why'
rm -f "$TMP/state/locked"
! bash "$A" --once --wanted-only >"$TMP/out" 2>&1 || fail 'accepted two modes'
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'with --wanted-only, applies the wanted state and claims nothing; one run at a time applies it'

# 13. Memory: the inventory's `memory` object, from /proc and the workers' slices.
#     Two held builds of 4 GiB guests: m1 running (its slice's memory.stat: 448 MiB anon, 16 MiB shmem,
#     48 MiB kernel, and the memfile plus 3.5 GiB of page cache as file, which never counts), m2
#     stopped. The floor's default is 10% of MemTotal, at least 4096; a set floor is reported as set.
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots"; mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
rm -f "$TMP/state/active-"*
HM1="sha256:$(printf '1%.0s' {1..64})" HM2="sha256:$(printf '2%.0s' {1..64})"
for i in 1 2; do
  h="$HM1"; [[ "$i" == 1 ]] || h="$HM2"
  snapfiles "$TMP/srv/snapshots/m$i-snap" 4096
  jq -n --arg h "$h" --arg i "$i" '{schema: "moca-sbx-template/1", id: ("m" + $i), worker: ("sbx_m" + $i), snapshot: ("m" + $i + "-snap"), manifest_hash: $h}' \
    >"$TMP/srv/templates/m$i-snap.json"
done
touch "$TMP/state/active-sbx-worker@sbx_m1.service"
mkdir -p "$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_m1.slice"
MIB=1048576
memstat() { # anon shmem kernel file [kernel_split]: a memory.stat for m1's slice, MiB
  local f="$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_m1.slice/memory.stat"
  { printf 'anon %d\nfile %d\n' $(($1 * MIB)) $(($4 * MIB))
    if [[ -n "${5:-}" ]]; then printf 'kernel_stack %d\npagetables %d\nslab %d\n' $((MIB * 8)) $((MIB * 8)) $((($3 - 16) * MIB))
    else printf 'kernel %d\n' $(($3 * MIB)); fi
    printf 'file_mapped %d\nshmem %d\nunevictable %d\ninactive_file %d\n' $((4096 * MIB)) $(($2 * MIB)) $((4096 * MIB)) $((3584 * MIB))
  } >"$f"
  echo $((($1 + $3 + $4) * MIB)) >"$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_m1.slice/memory.current"
}
memstat 448 16 48 $((4096 + 3584))
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
mem_run() { : >"$MOCK_LOG"; rm -f "$TMP/state/POST_"*; bash "$A" --wanted-only >"$TMP/out" 2>&1; }
INV="$TMP/state/POST_v1_hosts_host-1_inventory"
mem_run || fail 'the memory run failed'
jq -e --arg h1 "$HM1" '.memory == {memTotalMib: 16384, memAvailableMib: 12288, memFloorMib: 4096, memPressureFull10: 0.25,
    memPressureLimit: 10, runningWorkers: ["sbx_m1"], vmCommittedMib: {sbx_m1: 512}, memfileMismatch: []}
  and .limits.activeLimit == 0 and (.holds | length) == 2' "$INV" >/dev/null || fail "the memory object: $(jq -c .memory "$INV")"
grep -q '"psi"\|"sliceUnread"\|"memfileMismatch"' "$TMP/out" && fail 'a memory note in a summary with nothing to say'
grep -q '"errors":0' "$TMP/out" || fail 'the memory run counted an error'
# The 10% default on a big host (256 GiB: 26214 MiB), and a set floor and pressure limit as set.
printf 'MemTotal:       268435456 kB\nMemAvailable:   200000000 kB\n' >"$SYS/proc/meminfo"
mem_run || fail 'the big-host run failed'
jq -e '.memory.memFloorMib == 26214' "$INV" >/dev/null || fail "the 10% floor: $(jq -c .memory.memFloorMib "$INV")"
SBX_MEM_FLOOR_MIB=2048 SBX_MEM_PRESSURE_LIMIT=2.5 mem_run || fail 'the set-floor run failed'
jq -e '.memory.memFloorMib == 2048 and .memory.memPressureLimit == 2.5' "$INV" >/dev/null || fail 'a set floor or pressure limit'
printf 'MemTotal:       16777216 kB\nMemFree:         1000000 kB\nMemAvailable:   12582912 kB\n' >"$SYS/proc/meminfo"
# The kernel's three older lines in place of `kernel` (kernel_stack + pagetables + slab): the same 512.
memstat 448 16 48 $((4096 + 3584)) split
mem_run || fail 'the split-kernel run failed'
jq -e '.memory.vmCommittedMib == {sbx_m1: 512}' "$INV" >/dev/null || fail "no kernel line: $(jq -c .memory.vmCommittedMib "$INV")"
pass 'reports memTotal, memAvailable, PSI full avg10, the effective floor (10%, at least 4096; or set), and each running worker'"'"'s VMs from its slice'"'"'s memory.stat, never its page cache'

# 14. No /proc/pressure: no memPressureFull10 (no brake), one "psi":"absent" in the summary; never a
#     refusal. An unreadable slice: that worker left out of vmCommittedMib, and the summary names it.
mv "$SYS/proc/pressure" "$SYS/proc/pressure.off"
rm -f "$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_m1.slice/memory.stat"
mem_run || fail 'the no-PSI run failed'
jq -e '(.memory | has("memPressureFull10") | not) and .memory.vmCommittedMib == {} and .memory.runningWorkers == ["sbx_m1"]' "$INV" >/dev/null ||
  fail "no PSI, an unread slice: $(jq -c .memory "$INV")"
[[ "$(grep -o '"psi":"absent"' "$TMP/out" | wc -l | tr -d ' ')" == 1 ]] || fail 'the absent PSI is not said exactly once'
grep -q '"agent":"summary".*"psi":"absent","sliceUnread":\["sbx_m1"\]' "$TMP/out" || fail 'the summary does not say psi absent and the unread slice'
grep -q '"errors":0' "$TMP/out" || fail 'no PSI counted as an error'
mv "$SYS/proc/pressure.off" "$SYS/proc/pressure"
# A cache-heavy slice: 9 MiB anon, 27 kernel, 0 shmem, 7637 file (the 4092 memfile + cache).
memstat 9 0 27 7637
mem_run || fail 'the cache-heavy run failed'
jq -e '.memory.vmCommittedMib == {sbx_m1: 36}' "$INV" >/dev/null ||
  fail "the page cache counted as committed: $(jq -c .memory.vmCommittedMib "$INV")"
# A memory.stat with no anon line is unread, never 0.
printf 'file %d\nkernel %d\n' $((4096 * MIB)) $((27 * MIB)) >"$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_m1.slice/memory.stat"
mem_run || fail 'the no-anon run failed'
jq -e '.memory.vmCommittedMib == {}' "$INV" >/dev/null || fail 'a memory.stat without anon was not left out'
grep -q '"sliceUnread":\["sbx_m1"\]' "$TMP/out" || fail 'a memory.stat without anon was not named'
memstat 448 16 48 $((4096 + 3584))
pass 'no /proc/pressure: no brake field, said once; an unreadable or anon-less memory.stat is left out and named; page cache never counts'

# 15. A memory file that is not guest_ram_mb x 1 MiB: reported (memfileMismatch, an error line, the
#     summary's count), and that build's worker never started here, whatever the wanted state says.
snapfiles "$TMP/srv/snapshots/m2-snap" 4096 $((2048 * 1048576))
: >"$TMP/workers/sbx_m2.env"
jq -n --arg h "$HM2" '{run: [{template: "m2", buildId: $h, worker: "sbx_m2"}], stop: []}' >"$TMP/state/wanted-answer"
mem_run || fail 'the mismatch run failed'
jq -e --arg h "$HM2" '.memory.memfileMismatch == [$h]' "$INV" >/dev/null || fail 'the mismatch is not in the inventory'
grep -q '"agent":"error","why":"memfile mismatch: build '"$HM2"' (snapshot m2-snap): its memory file is 2147483648 bytes, not guest_ram_mb 4096 x 1 MiB' "$TMP/out" ||
  fail 'the mismatch is not an error line'
grep -q '"agent":"summary".*"memfileMismatch":1' "$TMP/out" || fail 'the summary does not count the mismatch'
grep -q 'systemctl start sbx-worker@sbx_m2.service' "$MOCK_LOG" && fail 'started a build whose memory file does not match'
jq -e --arg h "$HM2" '.event == "refused" and .buildId == $h and (.reason | startswith("memfile mismatch"))' "$TMP/state/POST_v1_hosts_host-1_workers_report" >/dev/null ||
  fail 'the refusal was not reported'
jq -e '.code == "memfile_mismatch"' "$TMP/state/POST_v1_hosts_host-1_workers_report" >/dev/null || fail 'the memfile refusal has no code'
rm -f "$TMP/srv/snapshots/m2-snap/memfile"
mem_run || fail 'the missing-memfile run failed'
jq -e --arg h "$HM2" '.memory.memfileMismatch == [$h]' "$INV" >/dev/null || fail 'a missing memfile is not a mismatch'
# The snapshot directory gone, its record left (#1401): still held (so a retire's removal reaches the
# record) and still refused, but said as a missing snapshot, never as a memory file of the wrong size.
rm -rf "$TMP/srv/snapshots/m2-snap"
mem_run || fail 'the missing-snapshot run failed'
jq -e --arg h "$HM2" '.memory.memfileMismatch == [$h] and ([.holds[].manifestHash] | index($h) != null)' "$INV" >/dev/null ||
  fail "a missing snapshot is not held and refused: $(jq -c . "$INV")"
grep -q '"agent":"error","why":"snapshot missing: build '"$HM2"' (snapshot m2-snap): .*/snapshots/m2-snap has no manifest.json, but its record .*/templates/m2-snap.json is still here; .*Retire the build' "$TMP/out" ||
  fail "a missing snapshot is not said as one: $(grep '"agent":"error"' "$TMP/out")"
grep -q 'memfile mismatch' "$TMP/out" && fail 'a missing snapshot is called a memfile mismatch'
grep -q 'systemctl start sbx-worker@sbx_m2.service' "$MOCK_LOG" && fail 'started a build whose snapshot is missing'
jq -e --arg h "$HM2" '.event == "refused" and .buildId == $h and .code == "memfile_mismatch" and (.reason | startswith("snapshot missing"))' \
  "$TMP/state/POST_v1_hosts_host-1_workers_report" >/dev/null || fail "the missing-snapshot refusal: $(cat "$TMP/state/POST_v1_hosts_host-1_workers_report")"
snapfiles "$TMP/srv/snapshots/m2-snap" 4096
mem_run || fail 'the fixed run failed'
jq -e '.memory.memfileMismatch == []' "$INV" >/dev/null || fail 'a matching memfile is still a mismatch'
grep -q 'systemctl start sbx-worker@sbx_m2.service' "$MOCK_LOG" || fail 'a matching memfile is not started'
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
rm -f "$TMP/state/active-sbx-worker@sbx_m2.service"
pass 'a memory file that is not guest_ram_mb x 1 MiB is reported in the inventory and the summary, and never started'

# 16. Its memory settings, refused (exit 2) before any call; no /proc/meminfo: no figures (an error
#     line), placement by activeLimit alone, never a refusal.
for bad in 'SBX_MEM_FLOOR_MIB=0' 'SBX_MEM_FLOOR_MIB=4G' 'SBX_MEM_FLOOR_MIB=04096' 'SBX_MEM_PRESSURE_LIMIT=0' \
  'SBX_MEM_PRESSURE_LIMIT=abc' 'SBX_MEM_PRESSURE_LIMIT=101' 'SBX_MEM_PRESSURE_LIMIT=-1' 'SBX_MEM_PRESSURE_LIMIT=1.234'; do
  : >"$MOCK_LOG"
  rc=0; env "$bad" bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted $bad (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $bad"
done
mv "$SYS/proc/meminfo" "$SYS/proc/meminfo.off"
mem_run || fail 'the no-meminfo run failed'
jq -e '(.memory | has("memTotalMib") or has("memAvailableMib") or has("memFloorMib") | not) and .memory.runningWorkers == ["sbx_m1"]' "$INV" >/dev/null ||
  fail "no meminfo: $(jq -c .memory "$INV")"
grep -q 'no MemTotal or MemAvailable in /proc/meminfo' "$TMP/out" || fail 'no meminfo is not an error line'
mv "$SYS/proc/meminfo.off" "$SYS/proc/meminfo"
pass 'refuses a bad SBX_MEM_FLOOR_MIB or SBX_MEM_PRESSURE_LIMIT before calling anything; no /proc/meminfo is an error line, not a refusal'

# 16b. A declared worker has no template record (the install.md flow writes none), so held_records()
#      never names it; its active sbx-worker@ unit must still be in runningWorkers, or the control
#      plane ships no egress records for its sandboxes (#1267). Its slice is counted like any other.
for rec in "$TMP/srv/templates"/*.json; do
  [[ "$(jq -r '.worker // ""' "$rec")" != sbx_default ]] || fail 'the test wrote a record for the declared worker'
done
touch "$TMP/state/active-sbx-worker@sbx_default.service"
mkdir -p "$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_default.slice"
printf 'anon %d\nshmem 0\nkernel %d\n' $((64 * MIB)) $((16 * MIB)) >"$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_default.slice/memory.stat"
mem_run || fail 'the recordless-declared-worker run failed'
jq -e '.memory.runningWorkers == ["sbx_m1", "sbx_default"] and .memory.vmCommittedMib.sbx_default == 80' "$INV" >/dev/null ||
  fail "an active worker with no record is not reported running: $(jq -c .memory "$INV")"
rm -f "$TMP/state/active-sbx-worker@sbx_default.service"
rm -rf "$SYS/sys/fs/cgroup/sbx.slice/sbx-sbx_default.slice"
pass 'an active sbx-worker@ unit with no template record is reported in runningWorkers, with its slice'"'"'s memory'

# 17. The start limit: SBX_START_CONCURRENCY, default 4, 0 refused; at most that many
#     workers starting at once, in the wanted order, the rest queued for a later run (startQueued);
#     "starting" from the wanted answer's `starting`, or, from a control plane without it, the agent's
#     own starts of the last SBX_START_WINDOW_S; a start never waited on; startSeconds once one is done.
rm -f "$TMP/state/active-"* "$TMP/srv/start-times" "$TMP/srv/start-seconds"
for i in 1 2 3 4 5 6; do : >"$TMP/workers/sbx_s$i.env"; done
# wanted [STARTING_JSON]: the six builds s1..s6 in `run`, in that order; with `starting` when given.
wanted() {
  jq -n --arg st "${1:-}" '{run: [range(1; 7) | tostring | {template: ("s" + .), buildId: ("sha256:s" + .), worker: ("sbx_s" + .)}],
    stop: []} + (if $st == "" then {} else {starting: ($st | fromjson)} end)' >"$TMP/state/wanted-answer"
}
started() { grep -o 'systemctl start sbx-worker@sbx_s[0-9]' "$MOCK_LOG" | sed 's/.*@sbx_//' | tr '\n' ' '; }
st_run() { : >"$MOCK_LOG"; rm -f "$TMP/state/POST_"*; bash "$A" --wanted-only >"$TMP/out" 2>&1; }
# The default, reported; no startSeconds before a start is done.
wanted '[]'
st_run || fail 'the start-limit run failed'
jq -e '.limits.startConcurrency == 4 and (.limits | has("startSeconds") | not)' "$INV" >/dev/null || fail "the default start limit: $(jq -c .limits "$INV")"
# Six wanted, none starting: the first four start, in order; two wait, and the summary says so.
[[ "$(started)" == 's1 s2 s3 s4 ' ]] || fail "six wanted, none starting, started: $(started)"
grep -q '"agent":"summary".*"startQueued":2}' "$TMP/out" || fail 'the summary does not count the queued starts'
grep -q '"started":4' "$TMP/out" || fail 'the summary does not count four starts'
[[ "$(stat -c %a "$TMP/srv/start-times" 2>/dev/null || stat -f %Lp "$TMP/srv/start-times")" == 600 ]] || fail 'start-times is not 0600'
[[ "$(wc -l <"$TMP/srv/start-times" | tr -d ' ')" == 4 ]] || fail 'start-times does not hold the four starts'
# Three still starting (s1-s3, from `starting`), s4 attached 40 s after its start: one slot, s5 starts.
# The agent measures startSeconds against its own clock, so the value is 40 plus however long this
# test took between stamping s4 and the agent's read: bounded by the wall time around the run, not a
# fixed window (a fixed 40-42 failed on a loaded machine).
T40=$(($(date +%s) - 40))
awk -v t="$T40" 'BEGIN { FS = OFS = "\t" } $1 == "sbx_s4" { $3 = t } { print }' "$TMP/srv/start-times" >"$TMP/st" && cat "$TMP/st" >"$TMP/srv/start-times"
wanted '["sha256:s1","sha256:s2","sha256:s3","sha256:s5","sha256:s6"]'
st_run || fail 'the three-starting run failed'
T_MAX=$(($(date +%s) - T40))
[[ "$(started)" == 's5 ' ]] || fail "three starting, started: $(started)"
grep -q '"startQueued":1}' "$TMP/out" || fail 'the summary does not count the one queued'
S4=$(sed -n 's/.*"agent":"attached","worker":"sbx_s4","startSeconds":\([0-9][0-9]*\)}.*/\1/p' "$TMP/out" | head -1)
[[ -n "$S4" ]] && ((S4 >= 40 && S4 <= T_MAX)) || fail "the done start is not said, or not 40-$T_MAX s: '${S4:-none}'"
# The next inventory reports the measured start time (s4's) beside the limit.
st_run || fail 'the run after a done start failed'
jq -e --argjson s "$S4" '.limits.startConcurrency == 4 and .limits.startSeconds == $s' "$INV" >/dev/null ||
  fail "startSeconds after a done start (want $S4): $(jq -c .limits "$INV")"
[[ "$(stat -c %a "$TMP/srv/start-seconds" 2>/dev/null || stat -f %Lp "$TMP/srv/start-seconds")" == 600 ]] || fail 'start-seconds is not 0600'
# A set limit is reported as set.
rm -f "$TMP/state/active-"* "$TMP/srv/start-times"
wanted '[]'
SBX_START_CONCURRENCY=2 st_run || fail 'the set-limit run failed'
{ [[ "$(started)" == 's1 s2 ' ]] && jq -e '.limits.startConcurrency == 2' "$INV" >/dev/null; } || fail "a set limit of 2: $(started)"
pass 'starts at most SBX_START_CONCURRENCY (default 4) less those starting, in order; queues the rest (startQueued); startSeconds once a start is done'

# 18. An older control plane (no `starting`): the agent's own starts of the last SBX_START_WINDOW_S
#     count as starting, so the limit still holds; past the window they no longer count.
rm -f "$TMP/state/active-"* "$TMP/srv/start-times" "$TMP/srv/start-seconds"
wanted ''
st_run || fail 'the old-control-plane run failed'
{ [[ "$(started)" == 's1 s2 s3 s4 ' ]] && grep -q '"startQueued":2}' "$TMP/out"; } || fail "old control plane, first run: $(started)"
st_run || fail 'the second old-control-plane run failed'
{ [[ -z "$(started)" ]] && grep -q '"startQueued":2}' "$TMP/out"; } || fail "old control plane, four in the window, started: $(started)"
OLD=$(($(date +%s) - 400))
awk -v t="$OLD" 'BEGIN { FS = OFS = "\t" } { $3 = t; print }' "$TMP/srv/start-times" >"$TMP/st" && cat "$TMP/st" >"$TMP/srv/start-times"
st_run || fail 'the past-the-window run failed'
{ [[ "$(started)" == 's5 s6 ' ]] && ! grep -q '"startQueued"' "$TMP/out"; } || fail "old control plane, past the window, started: $(started)"
jq -e '.limits | has("startSeconds") | not' "$INV" >/dev/null || fail 'startSeconds without a starting list'
pass 'with a control plane without a starting list, its own starts of the last SBX_START_WINDOW_S count, so the limit holds'

# 19. A start is never waited on: a worker that never attaches (still in `starting` run after run)
#     holds its slot, and each run returns at once; no `systemctl start --wait` (the mock blocks on one).
cat >"$TMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$MOCK_LOG"
case "$1" in
is-active) [[ -f "$MOCK_STATE/active-${!#}" ]] ;;
list-units)
  # As the first mock: the scopes in $MOCK_STATE/scopes, or the active workers.
  if [[ " $* " == *" --type=scope "* ]]; then cat "$MOCK_STATE/scopes" 2>/dev/null; exit 0; fi
  for f in "$MOCK_STATE"/active-sbx-worker@*.service; do
    [[ -e "$f" ]] || continue
    u="${f##*/}"; u="${u#active-}"
    printf '%s loaded active running worker\n' "$u"
  done
  ;;
start)
  [[ " $* " != *" --wait "* && " $* " != *" --block "* ]] || sleep 40
  [[ -f "$MOCK_STATE/start-skipped-${!#}" || -f "$MOCK_STATE/start-exited-${!#}" ]] || touch "$MOCK_STATE/active-${!#}" ;;
# show -p ConditionResult --value UNIT: no only for a start its conditions skipped. show -p ActiveState
# ... UNIT (the drain's check): KEY=VALUE lines, in systemd's order, not the asked one: ActiveState
# from state-<unit> (default active with active-<unit>, else inactive), Result from result-<unit>
# (default success), ExecMainStatus from status-<unit> (0), NRestarts from nrestarts-<unit> (0),
# InvocationID from inv-<unit> (inv1). show --timestamp=unix -p InactiveEnterTimestamp: @<exit-at-<unit>>
# (without --timestamp=unix, systemd's default form, which is not seconds).
show)
  u="${!#}"
  if [[ "$*" == *ConditionResult* && -f "$MOCK_STATE/start-skipped-$u" ]]; then echo no
  elif [[ "$*" == *ConditionResult* ]]; then echo yes
  elif [[ "$*" == *InactiveEnterTimestamp* && " $* " == *' --timestamp=unix '* ]]; then
    # --timestamp=unix: @<exit-at-<unit>>, or empty when it never went inactive.
    [[ ! -f "$MOCK_STATE/exit-at-$u" ]] || printf '@%s\n' "$(<"$MOCK_STATE/exit-at-$u")"
  elif [[ "$*" == *InactiveEnterTimestamp* ]]; then
    [[ ! -f "$MOCK_STATE/exit-at-$u" ]] || echo 'Sat 2026-12-26 10:00:00 UTC'
  elif [[ "$*" == *ActiveState* ]]; then
    a=inactive; [[ ! -f "$MOCK_STATE/active-$u" ]] || a=active; [[ ! -f "$MOCK_STATE/state-$u" ]] || a="$(<"$MOCK_STATE/state-$u")"
    printf 'NRestarts=%s\nExecMainStatus=%s\nResult=%s\nInvocationID=%s\nActiveState=%s\n' \
      "$(cat "$MOCK_STATE/nrestarts-$u" 2>/dev/null || echo 0)" "$(cat "$MOCK_STATE/status-$u" 2>/dev/null || echo 0)" \
      "$(cat "$MOCK_STATE/result-$u" 2>/dev/null || echo success)" "$(cat "$MOCK_STATE/inv-$u" 2>/dev/null || echo inv1)" "$a"
  fi ;;
# stop-nrestarts-<unit>: the stop finds the unit restarted (by Restart=on-failure) that many times;
# stop-inv-<unit>: with that InvocationID (a process started after the ask); stop-gate-<unit>: the
# shared root's status becomes that (a peer's cut during the stop).
stop)
  [[ ! -f "$MOCK_STATE/fail-stop-$2" ]] || exit 1
  rm -f "$MOCK_STATE/active-$2"
  [[ ! -f "$MOCK_STATE/stop-nrestarts-$2" ]] || cp "$MOCK_STATE/stop-nrestarts-$2" "$MOCK_STATE/nrestarts-$2"
  [[ ! -f "$MOCK_STATE/stop-inv-$2" ]] || cp "$MOCK_STATE/stop-inv-$2" "$MOCK_STATE/inv-$2"
  [[ ! -f "$MOCK_STATE/stop-gate-$2" ]] || cp "$MOCK_STATE/stop-gate-$2" "$MOCK_STATE/shared-status" ;;
esac
MOCK
chmod +x "$TMP/bin/systemctl"
rm -f "$TMP/state/active-"* "$TMP/srv/start-times"
wanted '["sha256:s1","sha256:s2","sha256:s3","sha256:s4","sha256:s5","sha256:s6"]'
for r in 1 2 3; do
  t0=$SECONDS
  st_run || fail "the never-attaching run $r failed"
  ((SECONDS - t0 < 30)) || fail "run $r waited on a start ($((SECONDS - t0)) s)"
  grep -q -- '--wait\|--block' "$MOCK_LOG" && fail 'a start was waited on'
  grep -q '"startQueued":2}' "$TMP/out" || fail "run $r: the two not started are not queued"
done
n=0; for f in "$TMP/state/active-sbx-worker@sbx_s"*; do [[ -e "$f" ]] && n=$((n + 1)); done
((n == 4)) || fail 'more than four started while none attached'
pass 'activation never waits on a start: workers that never attach hold their slots and each run returns at once'

# 19b. ... but a start counts for SBX_START_WINDOW_S at most: a listed worker still not attached after
#     it is stuck (an error line names it) and frees its slot. A listed active unit the book does not
#     hold is entered as first seen (`seen`), and its attach gives no start time.
OLD=$(($(date +%s) - 400))
awk -v t="$OLD" 'BEGIN { FS = OFS = "\t" } $1 != "sbx_s4" { $3 = t } { print }' "$TMP/srv/start-times" >"$TMP/st" && cat "$TMP/st" >"$TMP/srv/start-times"
st_run || fail 'the stuck-start run failed'
[[ "$(started)" == 's5 s6 ' ]] || fail "three stuck, one starting, started: $(started)"
for w in sbx_s1 sbx_s2 sbx_s3; do
  grep -q "\"agent\":\"error\".*worker $w started 4[0-9][0-9] s ago and is not attached" "$TMP/out" || fail "$w is not said stuck"
done
! grep -q 'worker sbx_s4 started' "$TMP/out" || fail 'a start within the window is said stuck'
! grep -q '"startQueued"' "$TMP/out" || fail 'starts queued behind stuck workers'
rm -f "$TMP/srv/start-times" "$TMP/srv/start-seconds"
st_run || fail 'the first-seen run failed'
[[ "$(grep -c $'\tseen$' "$TMP/srv/start-times")" == 6 ]] || fail "listed units not entered as seen: $(cat "$TMP/srv/start-times")"
wanted '[]'
st_run || fail 'the seen-attached run failed'
grep -q '"agent":"attached","worker":"sbx_s1"}' "$TMP/out" || fail 'a seen worker attaching is not said'
[[ ! -e "$TMP/srv/start-seconds" ]] || fail "a seen worker gave a start time: $(cat "$TMP/srv/start-seconds")"
pass 'a listed start counts for SBX_START_WINDOW_S at most: past it, stuck, said, and its slot freed; an unknown one is timed from first seen'

# 20. Its start settings, refused (exit 2) before any call.
for bad in 'SBX_START_CONCURRENCY=0' 'SBX_START_CONCURRENCY=04' 'SBX_START_CONCURRENCY=-1' 'SBX_START_CONCURRENCY=four' \
  'SBX_START_CONCURRENCY=1.5' 'SBX_START_WINDOW_S=0' 'SBX_START_WINDOW_S=5m'; do
  : >"$MOCK_LOG"
  rc=0; env "$bad" bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted $bad (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $bad"
done
grep -q 'SBX_START_WINDOW_S must be' "$TMP/out" || fail 'the window refusal does not say why'
rm -f "$TMP/state/active-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'refuses SBX_START_CONCURRENCY 0 or anything but a whole number from 1, and a bad SBX_START_WINDOW_S, before calling anything'

# 21. The idle grace: SBX_IDLE_GRACE_S, default 0, reported as limits.idleGraceSeconds;
#     a graced build (the wanted answer's `graced`) is kept running and never started, counted in the
#     summary ("graced":<n>, only when > 0); its stop is logged as ending a grace.
rm -f "$TMP/state/active-"* "$TMP/srv/start-times" "$TMP/srv/start-seconds" "$TMP/srv/graced"
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
st_run || fail 'the default-grace run failed'
jq -e '.limits.idleGraceSeconds == 0' "$INV" >/dev/null || fail "the default grace: $(jq -c .limits "$INV")"
! grep -q '"graced"' "$TMP/out" || fail 'the summary says graced with none'
SBX_IDLE_GRACE_S=900 st_run || fail 'the set-grace run failed'
jq -e '.limits.idleGraceSeconds == 900' "$INV" >/dev/null || fail "a set grace: $(jq -c .limits "$INV")"
# s1 wanted, s2 and s3 graced (s2's unit running, s3's not): s1 starts, s2 is counted, s3 never started.
touch "$TMP/state/active-sbx-worker@sbx_s2.service"
jq -n '{run: [range(1; 4) | tostring | {template: ("s" + .), buildId: ("sha256:s" + .), worker: ("sbx_s" + .)}],
  stop: [], starting: ["sha256:s1"], graced: ["sha256:s2", "sha256:s3"]}' >"$TMP/state/wanted-answer"
SBX_IDLE_GRACE_S=900 st_run || fail 'the graced run failed'
[[ "$(started)" == 's1 ' ]] || fail "a graced build was started: $(started)"
grep -q '"agent":"summary".*"graced":1}' "$TMP/out" || fail 'the summary does not count the graced worker'
[[ "$(stat -c %a "$TMP/srv/graced" 2>/dev/null || stat -f %Lp "$TMP/srv/graced")" == 600 ]] || fail 'the graced list is not 0600'
! grep -q 'sbx_s2\|sbx_s3' "$TMP/srv/start-times" || fail 'a graced build entered the start book'
# s2's grace ends (displaced or over): in `stop`, stopped, and said to end a grace.
jq -n '{run: [{template: "s1", buildId: "sha256:s1", worker: "sbx_s1"}],
  stop: [{template: "s2", buildId: "sha256:s2", worker: "sbx_s2"}], starting: [], graced: []}' >"$TMP/state/wanted-answer"
SBX_IDLE_GRACE_S=900 st_run || fail 'the grace-end run failed'
grep -q '"agent":"stopped","worker":"sbx_s2","was":"graced"}' "$TMP/out" || fail 'the end of a grace is not logged'
! grep -q '"graced":' "$TMP/out" || fail 'the summary counts a grace that ended'
[[ ! -e "$TMP/state/active-sbx-worker@sbx_s2.service" ]] || fail 'the worker whose grace ended still runs'
# A control plane without `graced` (older than 1.13.0): nothing graced, as before.
touch "$TMP/state/active-sbx-worker@sbx_s3.service"
jq -n '{run: [], stop: [{template: "s3", buildId: "sha256:s3", worker: "sbx_s3"}]}' >"$TMP/state/wanted-answer"
st_run || fail 'the no-graced run failed'
grep -q '"agent":"stopped","worker":"sbx_s3"}' "$TMP/out" || fail 'a plain stop is logged as a grace'
# Its settings, refused (exit 2) before any call.
for bad in 'SBX_IDLE_GRACE_S=-1' 'SBX_IDLE_GRACE_S=01' 'SBX_IDLE_GRACE_S=x' 'SBX_IDLE_GRACE_S=1.5' 'SBX_IDLE_GRACE_S=86401'; do
  : >"$MOCK_LOG"
  rc=0; env "$bad" bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted $bad (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $bad"
done
grep -q 'SBX_IDLE_GRACE_S must be' "$TMP/out" || fail 'the grace refusal does not say why'
rm -f "$TMP/state/active-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'reports SBX_IDLE_GRACE_S (default 0), keeps graced workers running without starting any, counts them, logs a grace that ends, refuses a bad value'
# 22. The egress step, in --wanted-only runs: off unless moca-egress is active (no
#     journal read, no post, no cursor file); on, it posts the proxy's events exactly as written, in
#     batches of up to 1000, the token from the 0600 header file; a failed post keeps the cursor and
#     re-sends the same batch; a non-event line is skipped and never posted. example.com hosts only.
SID=sbx-0123456789abcdef0123456789
printf '{"run":[],"stop":[],"egressSids":["%s"]}' "$SID" >"$TMP/state/wanted-answer"
EV='{"time":"2026-11-08T12:00:00.5Z","via":"moca-egress","vm_id":"vm-1","sid":"sbx-0123456789abcdef0123456789","host":"pypi.example.com","dial_addr":"192.0.2.10:443","method":"CONNECT","status":200,"bytes_up":10,"bytes_down":20,"decision":"tunnel"}'
EV2='{"time":"2026-11-08T12:00:01Z","via":"moca-egress","vm_id":"vm-1","sid":"sbx-0123456789abcdef0123456789","host":"files.example.com","method":"GET","path":"/x/","status":403,"bytes_up":0,"bytes_down":0,"credential":"mirror","decision":"destination_denied","coalesced":2}'
# entry CURSOR MESSAGE [MONOTONIC]: a journal entry of boot b1; the monotonic time defaults to the
# cursor's number (c12 -> 12), so entries are in journal order.
entry() { jq -cn --arg c "$1" --arg m "$2" --arg t "${3:-${1#c}}" '{__CURSOR: $c, __MONOTONIC_TIMESTAMP: $t, _BOOT_ID: "b1", MESSAGE: $m, _SYSTEMD_UNIT: "moca-egress.service"}'; }
# entries FROM TO MESSAGE: entry c<FROM> ... c<TO>, all MESSAGE, in one jq run (a jq per entry is slow).
entries() { jq -cn --argjson a "$1" --argjson b "$2" --arg m "$3" 'range($a; $b + 1) | {__CURSOR: "c\(.)", __MONOTONIC_TIMESTAMP: "\(.)", _BOOT_ID: "b1", MESSAGE: $m, _SYSTEMD_UNIT: "moca-egress.service"}'; }
{ entry c1 "$EV"; entry c2 'moca-egress: serving 3 allowlist entries'; entry c3 "$EV2"; } >"$TMP/state/journal"
egress_run() { : >"$MOCK_LOG"; rm -f "$TMP/state/egress-posts" "$TMP/state/wanted-read"; bash "$A" --wanted-only >"$TMP/out" 2>&1; }
# Off: the unit is not active, even if it is enabled (a stopped proxy: nothing to ship).
rm -f "$TMP/state/active-moca-egress.service" "$TMP/srv/egress.cursor" "$TMP/srv/egress.pending.json"
touch "$TMP/state/enabled-moca-egress.service"
egress_run || fail 'the egress-off run failed'
grep -q '^journalctl' "$MOCK_LOG" && fail 'read the journal with moca-egress not active'
grep -q '/egress' "$MOCK_LOG" && fail 'posted with moca-egress not active'
[[ ! -e "$TMP/srv/egress.cursor" && ! -e "$TMP/srv/egress.pending.json" ]] || fail 'wrote a cursor or batch with egress off'
grep -q '"egress":"off","egressRead":0,"egressAccepted":0,"egressRefused":0,"egressSkipped":0,"egressRejected":0,"egressNotOurs":0' "$TMP/out" || fail 'the off summary'
grep -q 'systemctl is-active --quiet moca-egress.service' "$MOCK_LOG" || fail 'the switch did not ask is-active'
grep -Eq 'systemctl (start|stop|restart|enable|disable)[^@]*moca-egress' "$MOCK_LOG" && fail 'acted on moca-egress'
# On: active but NOT enabled (install-host.sh reuses a P6 moca-egress without enabling it): both events
# posted as written, the proxy's own log line skipped, the cursor at the last entry.
rm -f "$TMP/state/enabled-moca-egress.service"
touch "$TMP/state/active-moca-egress.service"
egress_run || fail 'the egress run failed'
grep -q 'journalctl -u moca-egress.service -o json --all --no-pager -b' "$MOCK_LOG" || fail 'the first read is not from this boot'
jq -e --argjson a "$EV" --argjson b "$EV2" '.events == [$a, $b] and .cursor == "c3" and .oversized == []' "$TMP/state/egress-posts" >/dev/null ||
  fail 'the post does not carry exactly the proxy events and the last cursor'
jq -e '[.events[] | keys[]] - ["time","via","vm_id","sid","sub","host","dial_addr","method","path","status","bytes_up","bytes_down","credential","decision","dropped","coalesced"] == []' \
  "$TMP/state/egress-posts" >/dev/null || fail 'a field beyond the proxy Event was posted'
[[ "$(<"$TMP/srv/egress.cursor")" == c3 ]] || fail 'the cursor is not the last entry'
[[ "$(stat -c %a "$TMP/srv/egress.cursor" 2>/dev/null || stat -f %Lp "$TMP/srv/egress.cursor")" == 600 ]] || fail 'the cursor file is not 0600'
[[ ! -e "$TMP/srv/egress.pending.json" ]] || fail 'the posted batch was kept'
grep -q 'curl .*-H @.*/v1/hosts/host-1/egress' "$MOCK_LOG" || fail 'the post did not use the header file'
grep -q -- "$TOKEN" "$MOCK_LOG" "$TMP/out" && fail 'the token reached argv or output'
grep -q 'pypi.example.com' "$TMP/out" && fail 'an egress event was printed'
grep -q '"egress":"on","egressRead":3,"egressAccepted":2,"egressRefused":0,"egressSkipped":0,"egressRejected":0,"egressNotOurs":0' "$TMP/out" || fail 'the on summary'
grep -qE 'systemctl (start|stop|restart|reload|kill)[^@]*moca-egress' "$MOCK_LOG" && fail 'acted on moca-egress'
# Nothing new: nothing posted, the cursor unchanged.
egress_run || fail 'the idle egress run failed'
grep -q 'journalctl .*--after-cursor c3' "$MOCK_LOG" || fail 'did not resume after the cursor'
[[ ! -e "$TMP/state/egress-posts" ]] || fail 'posted with nothing new'
# The control plane down: an error, the cursor where it was, the batch kept; the next run re-sends it.
entry c4 "$EV" >>"$TMP/state/journal"
touch "$TMP/state/egress-fail"
egress_run || fail 'the failing egress run failed'
[[ "$(<"$TMP/srv/egress.cursor")" == c3 ]] || fail 'the cursor moved on a failed post'
grep -q '"errors":1,"installed":0,"preempted":0,"egress":"on"' "$TMP/out" || fail 'the failed post is not counted as an error'
grep -q 'egress post failed: the cursor stays' "$TMP/out" || fail 'the failed post is not said'
cp "$TMP/srv/egress.pending.json" "$TMP/pending.before"
entry c5 "$EV2" >>"$TMP/state/journal"
rm -f "$TMP/state/egress-fail"
egress_run || fail 'the retry run failed'
head -c "$(wc -c <"$TMP/pending.before")" "$TMP/state/egress-posts" | cmp -s - "$TMP/pending.before" || fail 'the retry did not re-send the same batch first'
jq -s -e '.[0].cursor == "c4" and .[1].cursor == "c5"' "$TMP/state/egress-posts" >/dev/null || fail 'the retry and the next batch'
[[ "$(<"$TMP/srv/egress.cursor")" == c5 ]] || fail 'the cursor after the retry'
# Batches of 1000: 1001 entries are two posts.
: >"$TMP/state/journal"
entries 6 1006 "$EV" >"$TMP/state/journal.new"
{ entry c5 "$EV2"; cat "$TMP/state/journal.new"; } >"$TMP/state/journal"
egress_run || fail 'the batch run failed'
jq -s -e '(map(.events | length) == [1000, 1]) and .[1].cursor == "c1006"' "$TMP/state/egress-posts" >/dev/null || fail 'not batches of 1000'
# An event over 8 KiB is kept back, and only its sid is sent, as oversized.
BIG="$(jq -cn --argjson e "$EV" '$e + {path: ("/" + ("a" * 9000))}')"
entry c1007 "$BIG" >>"$TMP/state/journal"
egress_run || fail 'the oversized run failed'
jq -e '.events == [] and .oversized == ["sbx-0123456789abcdef0123456789"]' "$TMP/state/egress-posts" >/dev/null || fail 'an oversized event'
# An event of 5 KiB (over journalctl's 4096-byte field limit without --all) is sent whole.
MID="$(jq -cn --argjson e "$EV" '$e + {path: ("/" + ("b" * 5000))}')"
entry c1008 "$MID" >>"$TMP/state/journal"
egress_run || fail 'the 5 KiB run failed'
jq -e --argjson m "$MID" '.events == [$m] and .oversized == []' "$TMP/state/egress-posts" >/dev/null || fail 'a 5 KiB event was not sent whole'
# A MESSAGE that is not text (journalctl's array of bytes) is not sent, and is said.
jq -cn '{__CURSOR: "c1009", __MONOTONIC_TIMESTAMP: "1009", _BOOT_ID: "b1", MESSAGE: [104, 255, 105], _SYSTEMD_UNIT: "moca-egress.service"}' >>"$TMP/state/journal"
egress_run || fail 'the unreadable run failed'
grep -q 'egress: 1 journal entries of moca-egress have a MESSAGE that is not text; not sent' "$TMP/out" || fail 'an unreadable MESSAGE was silent'
[[ "$(<"$TMP/srv/egress.cursor")" == c1009 ]] || fail 'the cursor after an unreadable entry'
pass 'ships egress events as written, only with moca-egress active (enabled or not), never acting on it; batches of 1000; a failed post keeps the cursor and retries the same batch'

# 23. A 400 invalid_request (a batch the control plane will never take) is set aside, never retried
#     forever: kept 0600 in egress.rejected/, the cursor past it, an error naming it; shipping goes on.
#     A 404 (an older control plane) and a 503 keep the batch and the cursor, and retry.
rm -f "$TMP/srv/egress.pending.json" "$TMP/srv/egress.mark" "$TMP/srv/egress.catchup"
{ entry c1 "$EV"; entry c2 "$EV2"; } >"$TMP/state/journal"
printf c1 >"$TMP/srv/egress.cursor"
for st in 404 503; do
  printf '%s' "$st" >"$TMP/state/egress-status"
  egress_run || fail "the $st run failed"
  [[ "$(<"$TMP/srv/egress.cursor")" == c1 ]] || fail "the cursor moved on a $st"
  [[ -f "$TMP/srv/egress.pending.json" ]] || fail "the batch was dropped on a $st"
  [[ ! -d "$TMP/srv/egress.rejected" ]] || fail "a $st batch was set aside as rejected"
  grep -q "egress post failed: the cursor stays, the next run retries (HTTP $st)" "$TMP/out" || fail "the $st error"
  grep -q '"egressRejected":0' "$TMP/out" || fail "the $st summary"
done
printf 400 >"$TMP/state/egress-status"
egress_run || fail 'the 400 run failed'
REJ="$(find "$TMP/srv/egress.rejected" -name '*.json' 2>/dev/null | head -1)"
[[ -n "$REJ" && ! -e "$TMP/srv/egress.pending.json" ]] || fail 'the refused batch was not set aside'
jq -e --argjson b "$EV2" '.events == [$b] and .cursor == "c2"' "$REJ" >/dev/null || fail 'the rejected file is not the batch'
[[ "$(stat -c %a "$REJ" 2>/dev/null || stat -f %Lp "$REJ")" == 600 ]] || fail 'the rejected file is not 0600'
[[ "$(<"$TMP/srv/egress.cursor")" == c2 ]] || fail 'the cursor did not move past the refused batch'
grep -q "refused a batch as malformed (400 invalid_request); kept in $REJ" "$TMP/out" || fail 'the 400 error does not name the file'
grep -q '"errors":1,.*"egressRejected":1' "$TMP/out" || fail 'the 400 summary'
grep -q -- "$TOKEN" "$MOCK_LOG" "$TMP/out" && fail 'the token reached argv or output'
grep -q 'events and oversized' "$TMP/out" && fail "the control plane's answer was printed"
rm -f "$TMP/state/egress-status"
entry c3 "$EV" >>"$TMP/state/journal"
egress_run || fail 'the run after a rejection failed'
jq -e '.cursor == "c3"' "$TMP/state/egress-posts" >/dev/null || fail 'shipping did not go on after a rejection'
pass 'a 400 batch is kept in egress.rejected/ (0600) and passed; a 404 or 503 keeps it and retries'

# 24. A stale cursor: one whose entry was rotated away (journalctl exits 0 for it and falls back, so the
#     agent checks with --cursor first) or one journalctl cannot parse (exit 1). An error, the old cursor
#     kept as egress.cursor.stale, a restart from this boot, and shipping goes on; entries already sent
#     (at or before egress.mark) are not sent again. Without a mark, the restart re-sends, and says so.
rm -f "$TMP/srv/egress.pending.json" "$TMP/srv/egress.cursor.stale" "$TMP/srv/egress.catchup" "$TMP/srv/egress.mark"
{ entry c10 "$EV"; entry c11 "$EV2"; } >"$TMP/state/journal"
egress_run || fail 'the first run of 15 failed'
[[ "$(<"$TMP/srv/egress.mark")" == 'b1 11' ]] || fail 'the position mark is not the last sent entry'
# The journal rotates: c10 and c11 are now under other cursors, and the agent's c11 is gone.
{ entry r10 "$EV" 10; entry r11 "$EV2" 11; entry r12 "$EV" 12; } >"$TMP/state/journal"
egress_run || fail 'the rotated run failed'
grep -q 'egress: the journal cursor is no longer valid; restarting from this boot' "$TMP/out" || fail 'no error for a rotated cursor'
grep -q 'journalctl -u moca-egress.service -o json --all --no-pager --cursor c11' "$MOCK_LOG" || fail 'the cursor was not checked with --cursor'
grep -q -- '--after-cursor c11' "$MOCK_LOG" && fail 'read after a stale cursor (journalctl falls back and re-reads)'
[[ "$(<"$TMP/srv/egress.cursor.stale")" == c11 ]] || fail 'the old cursor was not kept'
grep -q 'journalctl -u moca-egress.service -o json --all --no-pager -b' "$MOCK_LOG" || fail 'no restart from this boot'
jq -s -e --argjson a "$EV" '(map(.events) | add) == [$a] and .[-1].cursor == "r12"' "$TMP/state/egress-posts" >/dev/null ||
  fail 'the restart re-sent entries already sent, or did not ship the new one'
grep -q '"egressSkipped":2' "$TMP/out" || fail 'the skipped entries are not counted'
[[ "$(<"$TMP/srv/egress.cursor")" == r12 && ! -e "$TMP/srv/egress.catchup" ]] || fail 'not caught up after the restart'
entry r13 "$EV2" 13 >>"$TMP/state/journal"
egress_run || fail 'the run after the restart failed'
jq -e '.cursor == "r13" and (.events | length) == 1' "$TMP/state/egress-posts" >/dev/null || fail 'shipping did not go on after the restart'
grep -q '"errors":0' "$TMP/out" || fail 'an error after the restart'
# No mark: the restart says the control plane will store the re-sent entries twice.
rm -f "$TMP/srv/egress.mark"; printf gone >"$TMP/srv/egress.cursor"
egress_run || fail 'the no-mark run failed'
grep -q 'no position mark: entries of this boot already sent are sent again, and the control plane stores them twice' "$TMP/out" ||
  fail 'a re-send without a mark is silent'
jq -s -e '(map(.events | length) | add) == 4' "$TMP/state/egress-posts" >/dev/null || fail 'the no-mark restart did not re-send'
pass 'a rotated-away cursor is an error, kept as egress.cursor.stale, restarted from this boot without re-sending; no mark is said'

# 25. Only this host's sandboxes' events leave it: egressSids from the wanted state (activation's read,
#     and one more after the journal read when a batch has a sid not in it); another sid (a Moca P6
#     session's) is counted as egressNotOurs and never posted; an audit_dropped report is sent. An
#     older control plane (no egressSids): nothing sent.
rm -f "$TMP/srv/egress.pending.json" "$TMP/srv/egress.cursor" "$TMP/srv/egress.mark" "$TMP/srv/egress.catchup"
P6="$(jq -c '.sid = "p6-session-0001" | .host = "api.example.com"' <<<"$EV")"
DROP='{"time":"2026-11-08T12:00:02Z","via":"moca-egress","vm_id":"","sid":"","host":"","method":"","status":0,"bytes_up":0,"bytes_down":0,"decision":"audit_dropped","dropped":5}'
{ entry c1 "$EV"; entry c2 "$P6"; entry c3 "$DROP"; entry c4 "$P6"; } >"$TMP/state/journal"
egress_run || fail 'the filtered run failed'
jq -e --argjson a "$EV" --argjson d "$DROP" '.events == [$a, $d] and .cursor == "c4"' "$TMP/state/egress-posts" >/dev/null ||
  fail 'the post is not exactly our event and the drop report'
grep -q 'p6-session-0001\|api.example.com' "$TMP/state/egress-posts" "$TMP/out" && fail "another client's event left the host"
grep -q '"egressRead":4,"egressAccepted":2,.*"egressNotOurs":2' "$TMP/out" || fail 'egressNotOurs is not counted'
# A sid not in the list: the wanted state read again after the journal read (activation's and that one).
[[ "$(grep -c '/v1/hosts/host-1/wanted' "$MOCK_LOG")" == 2 ]] || fail 'a batch with another sid did not read the wanted state again'
[[ "$(<"$TMP/srv/egress.cursor")" == c4 ]] || fail 'the cursor after a filtered batch'
# A run whose activation is skipped for the lock reads the wanted state once, for egress; a batch of
# our sandbox's events only reads it no more.
entry c5 "$EV" >>"$TMP/state/journal"
touch "$TMP/state/locked-9" # the activation lock only
egress_run || fail 'the locked egress run failed'
rm -f "$TMP/state/locked-9"
[[ "$(grep -c '/v1/hosts/host-1/wanted' "$MOCK_LOG")" == 1 ]] || fail 'a lock-skipped run did not read the wanted state once'
jq -e '.cursor == "c5"' "$TMP/state/egress-posts" >/dev/null || fail 'a lock-skipped run did not ship'
# A sandbox created after activation's read of the wanted state: its first events are in the journal
# read, its sid only in the second read. They are sent, not counted egressNotOurs.
NEW=sbx-fedcba9876543210fedcba9876
EVN="$(jq -c --arg s "$NEW" '.sid = $s' <<<"$EV")"
entry c6 "$EVN" >>"$TMP/state/journal"
printf '{"run":[],"stop":[],"egressSids":["%s","%s"]}' "$SID" "$NEW" >"$TMP/state/wanted-later"
egress_run || fail 'the new-sandbox run failed'
jq -e --argjson n "$EVN" '.events == [$n] and .cursor == "c6"' "$TMP/state/egress-posts" >/dev/null ||
  fail "a new sandbox's first events were not sent"
grep -q '"egressNotOurs":0' "$TMP/out" || fail "a new sandbox's events were counted egressNotOurs"
# That second read failing: nothing sent, the cursor kept, an error line; the next run sends them.
entry c7 "$(jq -c '.host = "files.example.com"' <<<"$EVN")" >>"$TMP/state/journal"
printf x >"$TMP/state/wanted-later"
egress_run || fail 'the failed-refresh run failed'
[[ ! -e "$TMP/state/egress-posts" && "$(<"$TMP/srv/egress.cursor")" == c6 ]] || fail 'sent or moved the cursor without the second read'
grep -q 'egress: the wanted state unreadable after the journal read; nothing sent, the cursor kept' "$TMP/out" || fail 'the failed second read is not said'
printf '{"run":[],"stop":[],"egressSids":["%s","%s"]}' "$SID" "$NEW" >"$TMP/state/wanted-later"
egress_run || fail 'the run after the failed refresh failed'
jq -e '.cursor == "c7" and (.events | length) == 1' "$TMP/state/egress-posts" >/dev/null || fail 'the run after a failed second read did not send'
rm -f "$TMP/state/wanted-later"
# An older control plane: no egressSids, nothing sent, the cursor kept, an error line.
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
entry c8 "$EV" >>"$TMP/state/journal"
egress_run || fail 'the no-egressSids run failed'
[[ ! -e "$TMP/state/egress-posts" ]] || fail 'sent without egressSids'
grep -q '^journalctl' "$MOCK_LOG" && fail 'read the journal without egressSids'
grep -q 'the wanted state has no egressSids (a control plane older than openapi 1.14.0); nothing sent, the cursor kept' "$TMP/out" ||
  fail 'no error line for a missing egressSids'
[[ "$(<"$TMP/srv/egress.cursor")" == c7 ]] || fail 'the cursor moved without egressSids'
printf '{"run":[],"stop":[],"egressSids":["%s"]}' "$SID" >"$TMP/state/wanted-answer"
pass 'ships only the wanted state egressSids events (read again after the journal for an unknown sid) and drop reports, counts the rest egressNotOurs; nothing without egressSids'

# 26. The time budget: no new batch after EGRESS_BUDGET_S (120 s; 5 s here, by the test copy below,
#     with 3 s posts: SECONDS counts whole seconds, so the margins are wide),
#     the cursor at the last batch taken; the next run goes on.
sed 's/EGRESS_BUDGET_S=120$/EGRESS_BUDGET_S=5/' "$A" >"$TMP/host-agent-budget.sh"
grep -q 'EGRESS_BUDGET_S=5$' "$TMP/host-agent-budget.sh" || fail 'the budget constant is not EGRESS_BUDGET_S=120'
entries 7 3006 "$EV" >"$TMP/state/journal"
printf 3 >"$TMP/state/egress-sleep"
: >"$MOCK_LOG"; rm -f "$TMP/state/egress-posts"; printf c7 >"$TMP/srv/egress.cursor"
bash "$TMP/host-agent-budget.sh" --wanted-only >"$TMP/out" 2>&1 || fail 'the budget run failed'
rm -f "$TMP/state/egress-sleep"
[[ "$(jq -s length "$TMP/state/egress-posts")" == 2 ]] || fail "the budget did not stop the loop after 2 posts ($(jq -s length "$TMP/state/egress-posts"))"
grep -q 'egress: the 5 s budget is spent; the next run goes on' "$TMP/out" || fail 'the budget stop is not said'
[[ "$(<"$TMP/srv/egress.cursor")" == c2007 && ! -e "$TMP/srv/egress.pending.json" ]] || fail 'the cursor is not at the last batch taken'
grep -q '"errors":0' "$TMP/out" || fail 'the budget stop counted an error'
egress_run || fail 'the run after the budget failed'
jq -e '.cursor == "c3006" and (.events | length) == 999' "$TMP/state/egress-posts" >/dev/null || fail 'the next run did not go on'
grep -q 'EGRESS_BUDGET_S=120$' "$A" || fail 'the shipped budget is not 120 s'
rm -f "$TMP/state/active-moca-egress.service"
pass 'stops starting batches after the time budget, the cursor at the last batch taken; the next run goes on'

# 27. Removal of retired builds (§6.1 step 7): only a build the control plane names AND this host's
#     own record matches (manifest hash and worker), never a running worker, nothing else deleted;
#     a worker in `stop` beside `remove` is stopped, then removed, in one run.
#     The snapshots are well-formed (snapfiles), so the memory report says nothing of them.
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots"; mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
rm -f "$TMP/state/active-"*
H="sha256:$(printf 'e%.0s' {1..64})" W=sbx_ret_1 OTHER="sha256:$(printf 'f%.0s' {1..64})"
snapfiles "$TMP/srv/snapshots/ret-1" 4096; snapfiles "$TMP/srv/snapshots/keep-1" 4096
jq -n --arg h "$H" --arg w "$W" '{schema: "moca-sbx-template/1", id: "ret", worker: $w, snapshot: "ret-1", manifest_hash: $h}' >"$TMP/srv/templates/ret-1.json"
jq -n --arg h "$OTHER" '{schema: "moca-sbx-template/1", id: "keep", worker: "sbx_keep_1", snapshot: "keep-1", manifest_hash: $h}' >"$TMP/srv/templates/keep-1.json"
: >"$TMP/workers/$W.env"
wo() { : >"$MOCK_LOG"; rm -f "$TMP/state/POST_"*; bash "$A" --wanted-only >"$TMP/out" 2>&1; }
# A running worker the control plane names only in `remove` is not removed.
touch "$TMP/state/active-sbx-worker@$W.service"
jq -n --arg h "$H" --arg w "$W" '{run: [], stop: [], remove: [{template: "ret", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"
wo || fail 'the removal run failed'
grep -q 'still running' "$TMP/out" || fail 'a running worker was not skipped'
[[ -d "$TMP/srv/snapshots/ret-1" ]] || fail 'removed the snapshot of a running worker'
grep -q 'install-host --uninstall' "$MOCK_LOG" && fail 'uninstalled a running worker'
# In `stop` too: stopped, uninstalled, its snapshot and record gone, reported removed; the other untouched.
jq -n --arg h "$H" --arg w "$W" '{run: [], stop: [{template: "ret", buildId: $h, worker: $w}],
  remove: [{template: "ret", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"
wo || fail 'the removal run failed'
grep -q "\"agent\":\"stopped\",\"worker\":\"$W\"" "$TMP/out" || fail 'a retired worker was not stopped before its removal'
grep -q "\"agent\":\"removed\",\"worker\":\"$W\"" "$TMP/out" || fail 'a retired worker was not removed in the run that stopped it'
grep -qx "install-host --uninstall $W --keep-shared" "$MOCK_LOG" || fail 'the worker was not uninstalled alone (--keep-shared)'
[[ ! -e "$TMP/srv/snapshots/ret-1" && ! -e "$TMP/srv/templates/ret-1.json" ]] || fail 'the snapshot or its record is still there'
[[ -d "$TMP/srv/snapshots/keep-1" && -f "$TMP/srv/templates/keep-1.json" ]] || fail 'removed a build it was not asked to'
jq -e --arg h "$H" '.buildId == $h and .event == "removed"' "$TMP/state/POST_v1_hosts_host-1_workers_report" >/dev/null || fail 'the removal was not reported'
grep -q '"stopped":1,"removed":1,"errors":0' "$TMP/out" || fail 'the summary does not count the removal'
# A name this host's records do not match (a held build, another worker) deletes nothing; nor a malformed one.
jq -n --arg h "$OTHER" '{run: [], stop: [], remove: [{template: "keep", buildId: $h, worker: "sbx_wrong_1"}]}' >"$TMP/state/wanted-answer"
wo || fail 'the mismatched removal run failed'
[[ -d "$TMP/srv/snapshots/keep-1" && -f "$TMP/srv/templates/keep-1.json" ]] || fail 'removed a build whose worker did not match'
grep -q 'no template record here' "$TMP/out" || fail 'a mismatched removal does not say why'
grep -q 'workers/report' "$MOCK_LOG" && fail 'a mismatched removal was reported'
jq -n '{run: [], stop: [], remove: [{template: "x", buildId: "../../etc", worker: "sbx_x"}]}' >"$TMP/state/wanted-answer"
wo || fail 'the malformed removal run failed'
grep -q 'build id to remove is malformed' "$TMP/out" || fail 'a malformed build id was not refused'
# The name check before the delete: a record that matches but names no plain entry under snapshots/
# (a parent, a hidden entry, a path, an empty or missing name, a non-string) deletes nothing and
# reports nothing.
H2="sha256:$(printf 'd%.0s' {1..64})" W2=sbx_bad_1
mkdir -p "$TMP/srv/snapshots/.hidden" "$TMP/srv/snapshots/a/b" "$TMP/srv/snapshots/null"
rm_wanted() { jq -n --arg h "$1" --arg w "$2" '{run: [], stop: [], remove: [{template: "x", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"; }
rm_wanted "$H2" "$W2"
for name in '".."' '".hidden"' '"a/b"' '""' 'null' '42' '["x"]' '{}' 'absent'; do
  if [[ "$name" == absent ]]; then
    jq -n --arg h "$H2" --arg w "$W2" '{schema: "moca-sbx-template/1", worker: $w, manifest_hash: $h}'
  else
    jq -n --arg h "$H2" --arg w "$W2" --argjson n "$name" '{schema: "moca-sbx-template/1", worker: $w, snapshot: $n, manifest_hash: $h}'
  fi >"$TMP/srv/templates/bad-1.json"
  wo || fail "the removal run with snapshot $name failed"
  grep -q 'a template record names a bad snapshot' "$TMP/out" || fail "a record naming snapshot $name was not refused"
  [[ -f "$TMP/srv/templates/bad-1.json" && -d "$TMP/srv/snapshots/.hidden" && -d "$TMP/srv/snapshots/a/b" &&
    -d "$TMP/srv/snapshots/null" && -d "$TMP/srv/snapshots/keep-1" && -f "$TMP/srv/templates/keep-1.json" ]] ||
    fail "a record naming snapshot $name deleted something"
  ! grep -q 'install-host\|workers/report' "$MOCK_LOG" || fail "a record naming snapshot $name was uninstalled or reported"
done
rm -f "$TMP/srv/templates/bad-1.json"
# An uninstall that fails keeps the snapshot and its record, sends no report, and says why (its last
# lines: the log goes with the run's work directory). No install-host.sh at SBX_INSTALL_HOST, the same.
H3="sha256:$(printf 'c%.0s' {1..64})" W3=sbx_unin_1
snapfiles "$TMP/srv/snapshots/unin-1" 4096
jq -n --arg h "$H3" --arg w "$W3" '{schema: "moca-sbx-template/1", worker: $w, snapshot: "unin-1", manifest_hash: $h}' >"$TMP/srv/templates/unin-1.json"
: >"$TMP/workers/$W3.env"
rm_wanted "$H3" "$W3"
MOCK_UNINSTALL_FAIL=1 wo || fail 'the run with a failing uninstall failed'
grep -q "install-host.sh --uninstall $W3 failed: ==> stopping install-host.sh: the unit would not stop" "$TMP/out" ||
  fail 'a failed uninstall does not carry its last lines'
[[ -f "$TMP/srv/snapshots/unin-1/manifest.json" && -f "$TMP/srv/templates/unin-1.json" ]] || fail 'a failed uninstall lost the snapshot or its record'
! grep -q 'workers/report' "$MOCK_LOG" || fail 'a failed uninstall was reported'
SBX_INSTALL_HOST="$TMP/no-such-install-host" wo || fail 'the run with no install-host.sh failed'
grep -q "no install-host.sh at $TMP/no-such-install-host" "$TMP/out" || fail 'a missing install-host.sh is not named'
[[ -f "$TMP/srv/snapshots/unin-1/manifest.json" && -f "$TMP/srv/templates/unin-1.json" ]] || fail 'a missing install-host.sh lost the snapshot or its record'
! grep -q 'workers/report' "$MOCK_LOG" || fail 'a removal with no install-host.sh was reported'
# A snapshot that cannot be deleted keeps its record (the next run retries) and is not reported;
# once it can be, it goes. Skipped as root, whom a read-only directory does not stop.
if [[ "$(id -u)" != 0 ]]; then
  chmod 0555 "$TMP/srv/snapshots"
  wo || { chmod 0755 "$TMP/srv/snapshots"; fail 'the run with an undeletable snapshot failed'; }
  chmod 0755 "$TMP/srv/snapshots"
  grep -q 'could not delete snapshot unin-1: kept its record' "$TMP/out" || fail 'a failed delete does not say so'
  [[ -f "$TMP/srv/templates/unin-1.json" ]] || fail 'a failed delete dropped the record'
  ! grep -q 'workers/report' "$MOCK_LOG" || fail 'a failed delete was reported'
fi
wo || fail 'the retried removal failed'
[[ ! -e "$TMP/srv/snapshots/unin-1" && ! -e "$TMP/srv/templates/unin-1.json" ]] || fail 'the retried removal left the snapshot or its record'
jq -e --arg h "$H3" '.event == "removed" and .buildId == $h' "$TMP/state/POST_v1_hosts_host-1_workers_report" >/dev/null || fail 'the retried removal was not reported'
# A record whose snapshot directory was deleted outside the agent (#1401): its retire's removal
# deletes the record and is reported, so the build leaves the host's holds.
H4="sha256:$(printf 'd%.0s' {1..64})" W4=sbx_gone_1
jq -n --arg h "$H4" --arg w "$W4" '{schema: "moca-sbx-template/1", worker: $w, snapshot: "gone-1", manifest_hash: $h}' >"$TMP/srv/templates/gone-1.json"
rm_wanted "$H4" "$W4"
wo || fail 'the removal of a build with no snapshot directory failed'
[[ ! -e "$TMP/srv/templates/gone-1.json" ]] || fail 'the removal of a build with no snapshot directory left its record'
jq -e --arg h "$H4" '.event == "removed" and .buildId == $h' "$TMP/state/POST_v1_hosts_host-1_workers_report" >/dev/null ||
  fail 'the removal of a build with no snapshot directory was not reported'
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
wo || fail 'a wanted state without remove failed'
grep -q '"removed":0,"errors":0' "$TMP/out" || fail 'a wanted state without remove (an older control plane) is not taken'
pass 'removes a retired build only when named and matched by its own record, never a running worker or a bad snapshot name; a failed uninstall or delete keeps the record and is not reported'

# 27b. Distribution (host failover §5): with SBX_SHARED set (a plain absolute path, an existing
#      directory, not SBX_SRV, inside it or around it; refused at start otherwise) the inventory says
#      `shared`. In --once runs only, after the wanted state and under its own lock ($SBX_SRV/.dist.lock;
#      held: skipped with a note, activation unaffected), the wanted answer's `publish` copies a sealed
#      build (its snapshot, its own record's, and the record) to $SBX_SHARED/dist/<snapshot>/ through
#      dist/.tmp/<host id>/, reported `published` with its files' bytes; a dist copy already there with
#      a byte-equal manifest is reported again without a copy, one with another manifest is refused and
#      kept; a copy that fails leaves nothing and reports nothing; this host's leftover temp copies are
#      cleared, another host's never. `unpublish` removes a dist copy whose record is the named build's
#      and reports `unpublished`. Without SBX_SHARED, or for an entry that is not an object, an error line.
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots"; mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
rm -f "$TMP/state/active-"* "$TMP/state/dist-reports"
printf '{"builds":[]}' >"$TMP/state/claim-answer"
SH="$TMP/shared" HP="sha256:$(printf 'b%.0s' {1..64})" WP=sbx_pub_1
mkdir -p "$SH"
# The record's file name is not the snapshot's: the dist copy keeps it (template-record.name).
snapfiles "$TMP/srv/snapshots/pub-1" 1
chmod 0444 "$TMP/srv/snapshots/pub-1/memfile"; touch -t 202001020304 "$TMP/srv/snapshots/pub-1/memfile"
jq -n --arg h "$HP" --arg w "$WP" '{schema: "moca-sbx-template/1", id: "pub", worker: $w, snapshot: "pub-1", manifest_hash: $h}' >"$TMP/srv/templates/pub-rec.json"
pub_wanted() { jq -n --arg h "$1" --arg w "$2" '{run: [], stop: [], publish: [{template: "pub", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"; }
# A worker that answers -fence-times only (27d tests the fence): with SBX_SHARED every inventory asks.
printf '#!/usr/bin/env bash\n[[ "$1" == -fence-times ]] || exit 2\necho %s\n' "'{\"selfFenceS\":60,\"fsyncS\":30,\"detectS\":40,\"flushS\":60,\"freezeS\":6}'" >"$TMP/fence-worker"
chmod +x "$TMP/fence-worker"
donce() { : >"$MOCK_LOG"; rm -f "$TMP/state/POST_"* "$TMP/state/dist-reports"; SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="${DWO_SHARED-$SH}" bash "$A" --once >"$TMP/out" 2>&1; }
dwo() { rm -f "$TMP/state/dist-reports"; SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="${DWO_SHARED-$SH}" wo; }
mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
mtime_of() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"; }
own_tmp() { [[ -z "$(find "$SH/dist/.tmp/host-1" -mindepth 1 2>/dev/null)" ]]; }
# The inventory: `shared` only with SBX_SHARED set.
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
wo || fail 'the run without SBX_SHARED failed'
jq -e '.limits | has("shared") | not' "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null || fail 'the inventory says shared without SBX_SHARED'
dwo || fail 'the run with SBX_SHARED failed'
jq -e '.limits.shared == true' "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null || fail 'the inventory does not say shared with SBX_SHARED'
# Bad values refused (exit 2) before any call: relative, padded, trailing slash, SBX_SRV, inside it,
# around it, in both modes, by the string alone; a missing one (or one a symlink puts in SBX_SRV) in
# --once only, as a --wanted-only run never touches the shared mount (a dead one could hang it).
mkdir -p "$TMP/srv/inner"
ln -s "$TMP/srv/inner" "$TMP/shared-link"
for mode in --wanted-only --once; do
  for bad in shared "$SH " "$SH/" "$TMP/srv" "$TMP/srv/inner" "$TMP"; do
    : >"$MOCK_LOG"
    rc=0; SBX_SHARED="$bad" bash "$A" "$mode" >"$TMP/out" 2>&1 || rc=$?
    [[ "$rc" == 2 ]] && grep -q 'SBX_SHARED=' "$TMP/out" || fail "$mode accepted SBX_SHARED='$bad' (rc $rc)"
    [[ ! -s "$MOCK_LOG" ]] || fail "$mode called the control plane before refusing SBX_SHARED='$bad'"
  done
done
for bad in "$TMP/no-such-shared" "$TMP/shared-link"; do
  : >"$MOCK_LOG"
  rc=0; SBX_SHARED="$bad" bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] && grep -q 'SBX_SHARED=' "$TMP/out" || fail "--once accepted SBX_SHARED='$bad' (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "--once called the control plane before refusing SBX_SHARED='$bad'"
  SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$bad" bash "$A" --wanted-only >"$TMP/out" 2>&1 ||
    fail "--wanted-only stat'ed SBX_SHARED='$bad' (it must not touch the shared mount): $(cat "$TMP/out")"
done
rm "$TMP/shared-link"
rmdir "$TMP/srv/inner"
pub_wanted "$HP" "$WP"
# Never in the --wanted-only unit: its time limit would kill a long copy.
dwo || fail 'the wanted-only run with a publish failed'
[[ ! -e "$SH/dist/pub-1" && ! -s "$TMP/state/dist-reports" ]] || fail 'a --wanted-only run published'
# The distribution lock held: the step skipped with a note, the wanted state applied all the same.
touch "$TMP/state/locked-7" "$TMP/state/active-sbx-worker@sbx_lk_1.service"
jq -n --arg h "$HP" --arg w "$WP" '{run: [], stop: [{worker: "sbx_lk_1", buildId: $h}], publish: [{template: "pub", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"
donce || fail 'the run with the distribution lock held failed'
rm -f "$TMP/state/locked-7"
grep -q 'another run holds the distribution lock' "$TMP/out" || fail 'a held distribution lock is not a note'
grep -q '"agent":"stopped","worker":"sbx_lk_1"' "$TMP/out" || fail 'a held distribution lock held off the wanted state'
[[ ! -e "$SH/dist/pub-1" && ! -s "$TMP/state/dist-reports" ]] || fail 'published with the distribution lock held'
# A publish: the snapshot (its sealed modes and times kept) and the record beside it, no temp copy
# left, reported with its bytes: the snapshot's files and the two record files, exactly. This host's
# leftover temp copies (any snapshot's) are cleared; another host's are not this host's to clear.
mkdir -p "$SH/dist/.tmp/host-1/pub-1.999" "$SH/dist/.tmp/host-1/other-1.5" "$SH/dist/.tmp/host-2/pub-1.999"
pub_wanted "$HP" "$WP"
donce || fail 'the publish run failed'
D="$SH/dist/pub-1"
cmp -s "$D/manifest.json" "$TMP/srv/snapshots/pub-1/manifest.json" && cmp -s "$D/memfile" "$TMP/srv/snapshots/pub-1/memfile" ||
  fail 'the dist copy does not hold the snapshot'
[[ "$(mode_of "$D/memfile")" == 444 && "$(mtime_of "$D/memfile")" == "$(mtime_of "$TMP/srv/snapshots/pub-1/memfile")" ]] ||
  fail 'the dist copy lost the sealed mode or time (cp -a)'
cmp -s "$D/template-record.json" "$TMP/srv/templates/pub-rec.json" || fail 'the dist copy does not hold the template record'
[[ "$(<"$D/template-record.name")" == pub-rec.json ]] || fail 'the dist copy does not name the record file'
own_tmp || fail 'this host left (or did not clear) a temp copy'
[[ -d "$SH/dist/.tmp/host-2/pub-1.999" ]] || fail 'cleared another host'"'"'s temp copy'
want=$((1048576 + $(wc -c <"$TMP/srv/snapshots/pub-1/manifest.json") + $(wc -c <"$TMP/srv/templates/pub-rec.json") + 13))
jq -e --arg h "$HP" --argjson n "$want" '. == {event: "published", buildId: $h, snapshot: "pub-1", sizeBytes: $n}' "$TMP/state/dist-reports" >/dev/null ||
  fail "the published report is wrong (want $want bytes): $(cat "$TMP/state/dist-reports")"
[[ "$(wc -l <"$TMP/state/dist-reports")" -eq 1 ]] || fail 'a publish was reported more than once'
grep -q '"errors":0' "$TMP/out" || fail 'a publish ran with an error'
# Again, with a byte-equal manifest there: reported again, nothing copied (cp would fail).
mkdir -p "$TMP/cpfail"
cat >"$TMP/cpfail/cp" <<'MOCK'
#!/usr/bin/env bash
# cp into the shared dist fails part way: the target made, one file in it, exit 1. Any other cp is cp.
if [[ "${!#}" == */dist/* ]]; then mkdir -p "${!#}"; : >"${!#}/partial"; echo 'cp: write error: No space left on device' >&2; exit 1; fi
exec /bin/cp "$@"
MOCK
chmod +x "$TMP/cpfail/cp"
PATH="$TMP/cpfail:$PATH" donce || fail 'the repeated publish run failed'
jq -e --arg h "$HP" --argjson n "$want" '.event == "published" and .buildId == $h and .sizeBytes == $n' "$TMP/state/dist-reports" >/dev/null ||
  fail 'a repeated publish with an equal manifest is not reported published'
[[ ! -e "$D/partial" ]] && own_tmp || fail 'a repeated publish copied'
# Another manifest under the name: refused, the dist copy untouched, nothing reported.
printf '{"hash_version":2,"guest_ram_mb":2}' >"$D/manifest.json"
donce || fail 'the publish run over another manifest failed'
grep -q 'another manifest' "$TMP/out" || fail 'a dist copy with another manifest is not an error line'
[[ "$(<"$D/manifest.json")" == '{"hash_version":2,"guest_ram_mb":2}' && -f "$D/template-record.json" ]] || fail 'a publish over another manifest touched the dist copy'
[[ ! -s "$TMP/state/dist-reports" ]] && own_tmp || fail 'a publish over another manifest was reported or left a temp copy'
# A copy that fails part way: no dist copy, no temp copy, no report; the next poll publishes it.
rm -rf "$D"
PATH="$TMP/cpfail:$PATH" donce || fail 'the publish run with a failing copy failed'
grep -q '"agent":"error".*publish' "$TMP/out" || fail 'a failed copy is not an error line'
[[ ! -e "$D" ]] && own_tmp || fail 'a failed copy left a dist or temp copy'
[[ ! -s "$TMP/state/dist-reports" ]] || fail 'a failed copy was reported'
donce || fail 'the retried publish failed'
[[ -f "$D/manifest.json" ]] && jq -e '.event == "published"' "$TMP/state/dist-reports" >/dev/null || fail 'the retried publish did not publish'
# Refused as removal refuses: a malformed build or worker id, no record here, a record naming a bad
# snapshot, an entry that is not an object.
for e in "sha256:x $WP" "$HP sbx-bad" "sha256:$(printf '9%.0s' {1..64}) $WP"; do
  pub_wanted "${e% *}" "${e#* }"
  donce || fail "the publish run of $e failed"
  grep -q '"agent":"error"' "$TMP/out" || fail "a publish of $e is not refused"
  [[ ! -s "$TMP/state/dist-reports" ]] || fail "a publish of $e was reported"
done
HB="sha256:$(printf '8%.0s' {1..64})"
jq -n --arg h "$HB" --arg w "$WP" '{schema: "moca-sbx-template/1", worker: $w, snapshot: "..", manifest_hash: $h}' >"$TMP/srv/templates/bad-pub.json"
pub_wanted "$HB" "$WP"
donce || fail 'the publish run of a bad snapshot name failed'
grep -q 'a template record names a bad snapshot' "$TMP/out" || fail 'a bad snapshot name is not refused'
[[ ! -s "$TMP/state/dist-reports" ]] || fail 'a bad snapshot name was published'
rm -f "$TMP/srv/templates/bad-pub.json"
printf '{"run":[],"stop":[],"publish":["x"],"unpublish":[42]}' >"$TMP/state/wanted-answer"
donce || fail 'the run with entries that are not objects failed'
grep -q 'a publish entry is not an object' "$TMP/out" && grep -q 'an unpublish entry is not an object' "$TMP/out" ||
  fail 'an entry that is not an object is not an error line'
# Unpublish: only a dist copy whose record is the named build's goes, and is reported; again (a lost
# report), it is reported again; a bad name is refused and deletes nothing.
jq -n --arg h "$HB" '{run: [], stop: [], unpublish: [{buildId: $h, snapshot: "pub-1"}]}' >"$TMP/state/wanted-answer"
donce || fail 'the unpublish run of another build failed'
grep -q "unpublish of pub-1 refused: its template record is not build $HB's" "$TMP/out" || fail 'an unpublish of another build'"'"'s dist copy is not refused'
[[ -f "$D/manifest.json" && ! -s "$TMP/state/dist-reports" ]] || fail 'an unpublish of another build'"'"'s dist copy deleted or reported'
jq -n --arg h "$HP" '{run: [], stop: [], unpublish: [{buildId: $h, snapshot: "pub-1"}]}' >"$TMP/state/wanted-answer"
donce || fail 'the unpublish run failed'
[[ ! -e "$D" ]] || fail 'unpublish left the dist copy'
jq -e --arg h "$HP" '. == {event: "unpublished", buildId: $h}' "$TMP/state/dist-reports" >/dev/null || fail 'the unpublish was not reported'
donce || fail 'the repeated unpublish run failed'
jq -e '.event == "unpublished"' "$TMP/state/dist-reports" >/dev/null || fail 'a repeated unpublish was not reported'
mkdir -p "$SH/dist/keep-1"
for bad in '..' '.tmp' 'a/b' ''; do
  jq -n --arg h "$HP" --arg s "$bad" '{run: [], stop: [], unpublish: [{buildId: $h, snapshot: $s}]}' >"$TMP/state/wanted-answer"
  donce || fail "the unpublish run of '$bad' failed"
  grep -q '"agent":"error"' "$TMP/out" || fail "an unpublish of '$bad' is not refused"
  [[ -d "$SH/dist/keep-1" && -d "$SH/dist/.tmp/host-2/pub-1.999" && ! -s "$TMP/state/dist-reports" ]] || fail "an unpublish of '$bad' deleted or reported"
done
# Without SBX_SHARED: an error line each, nothing copied, deleted or reported.
pub_wanted "$HP" "$WP"
DWO_SHARED='' donce || fail 'the publish run without SBX_SHARED failed'
grep -q 'SBX_SHARED is not set' "$TMP/out" || fail 'a publish without SBX_SHARED is not an error line'
[[ ! -e "$D" && ! -s "$TMP/state/dist-reports" ]] || fail 'a publish without SBX_SHARED published'
jq -n '{run: [], stop: [], unpublish: [{buildId: "'"$HP"'", snapshot: "keep-1"}]}' >"$TMP/state/wanted-answer"
DWO_SHARED='' donce || fail 'the unpublish run without SBX_SHARED failed'
grep -q 'SBX_SHARED is not set' "$TMP/out" || fail 'an unpublish without SBX_SHARED is not an error line'
[[ -d "$SH/dist/keep-1" && ! -s "$TMP/state/dist-reports" ]] || fail 'an unpublish without SBX_SHARED deleted or reported'
rm -rf "$SH" "$TMP/srv/templates/pub-rec.json" "$TMP/srv/snapshots/pub-1" "$TMP/state/dist-reports" "$TMP/state/active-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'with SBX_SHARED (validated) the inventory says shared; in --once runs only, under its own lock, publish copies a sealed build and its record to the dist through this host'"'"'s temp dir, reported with its bytes, idempotent on an equal manifest, refused on another, nothing left by a failed copy; unpublish removes only the named build'"'"'s copy and reports; neither without SBX_SHARED'

# 27c. The copy (host failover §5): in the same distribution step, under .dist.lock, in --once runs
#      only and at most one per run, the wanted answer's `copy` entry ({template, buildId, worker,
#      snapshot, sizeBytes}) is copied from $SBX_SHARED/dist/<snapshot>/ to snapshots/.copy-<snapshot>
#      (the two record files left out), checked against the dist copy and the build id,
#      probe-restored there (microvm-worker -probe-restore, with the worker defaults, the probe slice
#      and the jail base), renamed onto snapshots/<snapshot>, its verify cache seeded (best effort),
#      and only then held, by its record restored byte for byte under its own name. While it runs,
#      $SBX_SRV/copying/<hex> lists it in every inventory's `copying` (either unit's). A failure is
#      reported copy_failed with its code (probe exit 2 hash_mismatch, 3 incompatible, 4 copy_failed
#      then, again, incompatible, 5 copy_failed; disk below the floor) and leaves nothing; a 404 to it
#      is final. Leftovers of a run that died are swept under the lock; a repeat is a no-op; removal
#      takes a build's copy leftovers too.
cp "$TMP/template-build.orig" "$TMP/bin/template-build"
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots" "$TMP/srv/copying" "$TMP/srv/copy-probe-failed"
mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
rm -f "$TMP/state/active-"* "$TMP/state/dist-reports" "$TMP/state/dist-status"
printf '{"builds":[]}' >"$TMP/state/claim-answer"
SH="$TMP/shared" WC=sbx_cpy_1 INV="$TMP/state/POST_v1_hosts_host-1_inventory"
HC1="sha256:$(printf 'd%.0s' {1..64})" HC2="sha256:$(printf 'e%.0s' {1..64})"
mkdir -p "$TMP/cp-bundle"
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\nSH_WORKSPACE_IDLE=600\n' >"$TMP/cp-bundle/worker-defaults.env"
# microvm-worker: logs its argv. -probe-restore DIR exits with $MOCK_STATE/probe-rc (default 0), its
# last stderr line naming a registry host (redacted on the way out); it keeps what it saw: its env's SH_
# lines (probe-env), the copying markers (probe-copying), whether the record was there (probe-record)
# and, with $MOCK_STATE/probe-inventory, the inventory a --wanted-only run sends mid-copy
# (probe-inventory.json). -verify-snapshot DIR exits $MOCK_STATE/verify-rc (default 0) and keeps
# whether the record was there (verify-record). Each keeps whether fd 7 (the distribution lock) was
# open in it (probe-fd7, verify-fd7); the probe also keeps the markers' contents (probe-marker).
# -fence-times (not in $MOCK_LOG: every inventory with SBX_SHARED asks) adds its whole env to
# fence-env, writes $MOCK_STATE/fence-err to stderr and, with $MOCK_STATE/fence-rc, exits with it;
# else prints $MOCK_STATE/fence-out or, by default, the five terms from its env as the worker reads
# them (exit 2 on a value that is not a positive whole number).
cat >"$TMP/bin/microvm-worker" <<'MOCK'
#!/usr/bin/env bash
[[ "$1" == -fence-times ]] || printf 'microvm-worker %s\n' "$*" >>"$MOCK_LOG"
rec="$SBX_SRV/templates/$(cat "$MOCK_STATE/probe-rec-name" 2>/dev/null)"
case "$1" in
-probe-restore)
  env | grep '^SH_\|^RELAY_' | sort >"$MOCK_STATE/probe-env"
  ls "$SBX_SRV/copying" >"$MOCK_STATE/probe-copying" 2>/dev/null || :
  cat "$SBX_SRV/copying/"* >"$MOCK_STATE/probe-marker" 2>/dev/null || :
  if [[ -f "$rec" ]]; then echo yes; else echo no; fi >"$MOCK_STATE/probe-record"
  if { : >&7; } 2>/dev/null; then echo open; else echo closed; fi >"$MOCK_STATE/probe-fd7"
  if [[ -f "$MOCK_STATE/probe-inventory" ]]; then
    bash "$MOCK_AGENT" --wanted-only >/dev/null 2>&1
    cp "$MOCK_STATE/POST_v1_hosts_host-1_inventory" "$MOCK_STATE/probe-inventory.json"
  fi
  rc="$(cat "$MOCK_STATE/probe-rc" 2>/dev/null || echo 0)"
  echo 'verifying ...' >&2
  echo "microvm-worker: -probe-restore $2: outcome $rc pulling registry.example.com/img" >&2
  exit "$rc" ;;
-fence-times)
  env | sort >>"$MOCK_STATE/fence-env"
  [[ ! -f "$MOCK_STATE/fence-err" ]] || cat "$MOCK_STATE/fence-err" >&2
  [[ ! -f "$MOCK_STATE/fence-rc" ]] || exit "$(cat "$MOCK_STATE/fence-rc")"
  if [[ -f "$MOCK_STATE/fence-out" ]]; then cat "$MOCK_STATE/fence-out"; exit 0; fi
  for v in "${SH_WORKER_SELF_FENCE_SECONDS:-60}" "${SH_EXEC_FSYNC_SECONDS:-30}"; do
    [[ "$v" =~ ^[1-9][0-9]*$ ]] || { echo "microvm-worker: -fence-times: \"$v\" must be a positive integer" >&2; exit 2; }
  done
  # As the worker: SH_RELAY_LIVENESS=1 reports the liveness deadline, 15; unset or 0 the keepalive's 40.
  case "${SH_RELAY_LIVENESS-}" in
  1) detect=15 ;;
  '' | 0) detect=40 ;;
  *) echo "microvm-worker: -fence-times: SH_RELAY_LIVENESS=\"$SH_RELAY_LIVENESS\" must be 0, 1 or unset" >&2; exit 2 ;;
  esac
  printf '{"selfFenceS":%s,"fsyncS":%s,"detectS":%s,"flushS":60,"freezeS":6}\n' "${SH_WORKER_SELF_FENCE_SECONDS:-60}" "${SH_EXEC_FSYNC_SECONDS:-30}" "$detect"
  exit 0 ;;
-verify-snapshot)
  if [[ -f "$rec" ]]; then echo yes; else echo no; fi >"$MOCK_STATE/verify-record"
  if { : >&7; } 2>/dev/null; then echo open; else echo closed; fi >"$MOCK_STATE/verify-fd7"
  echo "microvm-worker: -verify-snapshot $2: outcome" >&2
  exit "$(cat "$MOCK_STATE/verify-rc" 2>/dev/null || echo 0)" ;;
esac
exit 2
MOCK
chmod +x "$TMP/bin/microvm-worker"
echo cpy-rec.json >"$TMP/state/probe-rec-name"
# df: a fixed 100 GiB free on SBX_SRV, so the floor is exact (the real free space moves).
mkdir -p "$TMP/dfbin"
cat >"$TMP/dfbin/df" <<'MOCK'
#!/usr/bin/env bash
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo '/dev/x 209715200 104857600 104857600 50% /'
MOCK
# sync: logged, so the syncs after the rename and the record can be seen.
printf '#!/usr/bin/env bash\nprintf "sync %%s\\n" "$*" >>"$MOCK_LOG"\n' >"$TMP/dfbin/sync"
chmod +x "$TMP/dfbin/df" "$TMP/dfbin/sync"
# dist_make SNAP HASH: a published dist copy, as publish leaves it (the record named <SNAP minus -1>-rec.json).
dist_make() {
  local d="$SH/dist/$1"
  rm -rf "$d"; mkdir -p "$d"
  printf '{"hash_version":2,"hash":"%s","guest_ram_mb":1}' "$2" >"$d/manifest.json"
  dd if=/dev/zero of="$d/memfile" bs=1 count=0 seek=1048576 2>/dev/null
  chmod 0444 "$d/memfile"
  jq -n --arg h "$2" --arg w "$WC" --arg s "$1" '{schema: "moca-sbx-template/1", id: "cpy", worker: $w, snapshot: $s, manifest_hash: $h}' >"$d/template-record.json"
  printf '%s-rec.json\n' "${1%-1}" >"$d/template-record.name"
}
# copy_entry SNAP HASH [SIZE]: one copy entry; copy_wanted ENTRY...: the wanted answer with them.
copy_entry() { jq -cn --arg s "$1" --arg h "$2" --arg w "$WC" --argjson n "${3:-1048700}" '{template: "cpy", buildId: $h, worker: $w, snapshot: $s, sizeBytes: $n}'; }
copy_wanted() { jq -s '{run: [], stop: [], copy: .}' <<<"$*" >"$TMP/state/wanted-answer"; }
cpo() {
  : >"$MOCK_LOG"; rm -f "$TMP/state/POST_"* "$TMP/state/dist-reports" "$TMP/state/probe-"{env,copying,record,inventory.json} "$TMP/state/verify-record"
  PATH="$TMP/dfbin:$PATH" SBX_SHARED="$SH" SBX_WORKER_BIN="$TMP/bin/microvm-worker" SBX_AGENT_BUNDLE="$TMP/cp-bundle" MOCK_AGENT="$A" \
    bash "$A" --once >"$TMP/out" 2>&1
}
cpwo() { PATH="$TMP/dfbin:$PATH" SBX_SHARED="$SH" SBX_WORKER_BIN="$TMP/bin/microvm-worker" SBX_AGENT_BUNDLE="$TMP/cp-bundle" wo; }
no_leftovers() { [[ -z "$(find "$TMP/srv/snapshots" -maxdepth 1 -name '.copy-*')" && -z "$(ls "$TMP/srv/copying" 2>/dev/null)" ]]; }
probe_calls() { grep -c '^microvm-worker -probe-restore' "$MOCK_LOG" || true; }
D1="$SH/dist/cpy-1" S1="$TMP/srv/snapshots/cpy-1" R1="$TMP/srv/templates/cpy-rec.json"
dist_make cpy-1 "$HC1"
# Never in the --wanted-only unit: nothing copied, no probe.
copy_wanted "$(copy_entry cpy-1 "$HC1")"
cpwo || fail 'the wanted-only run with a copy failed'
[[ ! -e "$S1" && ! -e "$R1" && "$(probe_calls)" == 0 ]] && no_leftovers || fail 'a --wanted-only run copied'
jq -e '.copying == []' "$INV" >/dev/null || fail "an inventory with no copy running does not say copying []: $(cat "$INV")"
# A good copy: probed in .copy-cpy-1, listed in `copying` (a --wanted-only inventory mid-copy too),
# then renamed, its verify cache seeded, and only then held by its record (byte for byte, its own
# name); nothing reported, nothing left.
touch "$TMP/state/probe-inventory"
cpo || fail 'the copy run failed'
rm -f "$TMP/state/probe-inventory"
grep -q "^microvm-worker -probe-restore $TMP/srv/snapshots/.copy-cpy-1\$" "$MOCK_LOG" || fail "the probe did not run on the .copy- dir: $(cat "$MOCK_LOG")"
grep -q "^microvm-worker -verify-snapshot $S1\$" "$MOCK_LOG" || fail 'the verify cache was not seeded on the final dir'
[[ "$(grep -n '^microvm-worker' "$MOCK_LOG" | cut -d: -f2 | cut -d' ' -f2 | tr '\n' ' ')" == '-probe-restore -verify-snapshot ' ]] ||
  fail 'the probe did not run before the verify-snapshot'
[[ "$(<"$TMP/state/probe-record")" == no && "$(<"$TMP/state/verify-record")" == no ]] || fail 'the record was written before the probe or the rename'
[[ "$(<"$TMP/state/probe-copying")" == "${HC1#sha256:}" && "$(<"$TMP/state/probe-marker")" == cpy-1 ]] ||
  fail 'no copying marker naming the snapshot while the probe ran'
[[ "$(<"$TMP/state/probe-fd7")" == closed && "$(<"$TMP/state/verify-fd7")" == closed ]] || fail 'the probe or the verify inherited the distribution lock (fd 7)'
grep -qx "sync -f $S1" "$MOCK_LOG" && grep -qx "sync -f $TMP/srv/templates" "$MOCK_LOG" || fail "the snapshot dir or templates/ was not synced: $(grep sync "$MOCK_LOG")"
jq -e --arg h "$HC1" '.copying == [$h] and (.holds | length) == 0' "$TMP/state/probe-inventory.json" >/dev/null ||
  fail "the mid-copy inventory does not list the build in copying: $(cat "$TMP/state/probe-inventory.json")"
grep -qx 'SH_PARENT_CGROUP=sbx.slice/sbx-probe.slice' "$TMP/state/probe-env" && grep -qx "SH_CHROOT_BASE=$TMP/srv/jail" "$TMP/state/probe-env" &&
  grep -qx 'SH_WORKSPACE_IDLE=600' "$TMP/state/probe-env" && grep -qx 'SH_VMM=firecracker' "$TMP/state/probe-env" ||
  fail "the probe did not get the worker defaults, the probe slice and the jail base: $(cat "$TMP/state/probe-env")"
cmp -s "$R1" "$D1/template-record.json" || fail 'the record was not restored byte for byte under its own name'
cmp -s "$S1/manifest.json" "$D1/manifest.json" && cmp -s "$S1/memfile" "$D1/memfile" || fail 'the snapshot was not copied'
[[ "$(mode_of "$S1/memfile")" == 444 ]] || fail 'the copy lost the sealed mode (cp -a)'
[[ ! -e "$S1/template-record.json" && ! -e "$S1/template-record.name" ]] || fail 'the record files went into the snapshot dir'
no_leftovers || fail 'a good copy left a .copy- dir or a marker'
[[ ! -s "$TMP/state/dist-reports" ]] || fail "a good copy was reported: $(cat "$TMP/state/dist-reports")"
grep -q '"agent":"copied","snapshot":"cpy-1"' "$TMP/out" && grep -q '"errors":0' "$TMP/out" || fail 'a good copy is not logged copied, or had an error'
cpwo || fail 'the inventory run after the copy failed'
jq -e --arg h "$HC1" '.copying == [] and ([.holds[].manifestHash] == [$h])' "$INV" >/dev/null || fail "after the copy the inventory still says copying, or does not hold it: $(cat "$INV")"
# A repeat (the entry listed again, twice): a no-op, no probe, no report.
copy_wanted "$(copy_entry cpy-1 "$HC1")" "$(copy_entry cpy-1 "$HC1")"
cpo || fail 'the repeated copy run failed'
[[ "$(probe_calls)" == 0 && ! -s "$TMP/state/dist-reports" ]] && grep -q '"errors":0' "$TMP/out" || fail 'a repeat entry was copied again or reported'
! grep -q '"agent":"copied"' "$TMP/out" || fail 'a repeat of a held build did anything'
# The snapshot there with the same manifest and no record (an operator's copy, say): probed in
# place, not copied, and only then held. Read-only: a probe or a verify that fails there leaves it as
# it is, reported with a reason that says so (the marker says in-place, so no sweep takes it either).
rm -f "$R1"
cpo || fail 'the run after a lost record failed'
cmp -s "$R1" "$D1/template-record.json" && [[ "$(probe_calls)" == 1 && ! -s "$TMP/state/dist-reports" ]] &&
  grep -q "^microvm-worker -probe-restore $S1\$" "$MOCK_LOG" || fail 'a snapshot in place was not probed before its record was written'
[[ "$(sed -n 2p "$TMP/state/probe-marker")" == in-place ]] || fail "the copying marker of a snapshot in place does not say in-place: $(cat "$TMP/state/probe-marker")"
for e in 'probe-rc 2 hash_mismatch' 'probe-rc 5 copy_failed' 'verify-rc 1 hash_mismatch'; do
  read -r f v c <<<"$e"
  rm -f "$R1"; echo "$v" >"$TMP/state/$f"
  cpo || fail "the in-place run with $f $v failed"
  rm -f "$TMP/state/$f"
  # The path in the reason is matched loosely: redact may mask part of the random $TMP.
  jq -e --arg c "$c" '.code == $c and .inPlace == true and (.reason | test("^probed in place, left as it is \\(remove .*/snapshots/cpy-1 for a fresh copy\\): "))' \
    "$TMP/state/dist-reports" >/dev/null || fail "an in-place $f $v is not $c saying it was left: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
  [[ -f "$S1/manifest.json" && -f "$S1/memfile" && ! -e "$R1" ]] && no_leftovers ||
    fail "a snapshot in place that failed ($f $v) was held, or not left as it is"
done
cpo || fail 'the copy after the in-place failure failed'
[[ -f "$R1" ]] || fail 'the build in place was not held after its failures'
# A stale marker (a run killed after the rename, before the record) names its snapshot: swept with
# it when no record holds it; a snapshot no marker names (an operator's), one a marker says was
# probed in place (a run killed mid-probe of an operator's copy) and a held one never.
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
mkdir -p "$TMP/srv/copying" "$TMP/srv/snapshots/gone-1" "$TMP/srv/snapshots/op-1" "$TMP/srv/snapshots/op-2"
echo gone-1 >"$TMP/srv/copying/${HC2#sha256:}"; echo cpy-1 >"$TMP/srv/copying/$(printf 'a%.0s' {1..64})"
printf 'op-2\nin-place\n' >"$TMP/srv/copying/$(printf 'c%.0s' {1..64})"
cpo || fail 'the sweep of a stale marker failed'
[[ ! -e "$TMP/srv/snapshots/gone-1" && -d "$TMP/srv/snapshots/op-1" && -d "$TMP/srv/snapshots/op-2" && -f "$S1/manifest.json" && -f "$R1" ]] && no_leftovers ||
  fail 'the sweep did not take the stale marker'"'"'s unheld snapshot, or took another (an operator'"'"'s, one probed in place, a held one)'
rm -rf "$TMP/srv/snapshots/op-1" "$TMP/srv/snapshots/op-2"
copy_wanted "$(copy_entry cpy-1 "$HC1")"
pass 'a copy is probed in .copy-<snap> (the lock fd closed) while every inventory lists it copying, renamed, synced, verified, and held by its record last; a repeat is a no-op; a snapshot in place is probed first; a stale marker takes its unheld snapshot only'

# Each probe exit's report; nothing left. 4 once is copy_failed (and marked), 4 again incompatible.
rm -rf "$S1" "$R1"
copy_wanted "$(copy_entry cpy-1 "$HC1")"
for e in '2 hash_mismatch' '3 incompatible' '4 copy_failed' '5 copy_failed' '4 copy_failed' '4 incompatible' '6 refused' '7 copy_failed'; do
  echo "${e% *}" >"$TMP/state/probe-rc"
  cpo || fail "the copy run with probe exit ${e% *} failed"
  jq -e --arg h "$HC1" --arg c "${e#* }" '.event == "copy_failed" and .buildId == $h and .code == $c and
    (has("inPlace") | not) and (.reason | test("outcome [0-9] pulling <registry>/img$"))' "$TMP/state/dist-reports" >/dev/null ||
    fail "probe exit ${e% *}: want ${e#* }: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
  [[ "$(wc -l <"$TMP/state/dist-reports")" -eq 1 ]] || fail 'a failed copy was reported more than once'
  [[ ! -e "$S1" && ! -e "$R1" ]] && no_leftovers || fail "probe exit ${e% *} left a snapshot, a record, a .copy- dir or a marker"
  case "$e" in
  '4 copy_failed') [[ -f "$TMP/srv/copy-probe-failed/${HC1#sha256:}" ]] || fail 'a first probe exit 4 left no probe-failed marker' ;;
  *) [[ ! -e "$TMP/srv/copy-probe-failed/${HC1#sha256:}" ]] || fail "probe exit ${e% *} kept the probe-failed marker" ;;
  esac
done
# 4, then 0: held, and the probe-failed marker cleared.
echo 4 >"$TMP/state/probe-rc"; cpo || fail 'the copy run with probe exit 4 failed'
[[ -f "$TMP/srv/copy-probe-failed/${HC1#sha256:}" ]] || fail 'probe exit 4 left no probe-failed marker'
echo 0 >"$TMP/state/probe-rc"; cpo || fail 'the copy run after a probe exit 4 failed'
[[ -f "$R1" && ! -s "$TMP/state/dist-reports" && ! -e "$TMP/srv/copy-probe-failed/${HC1#sha256:}" ]] || fail 'a 4 then a 0 is not held with the marker cleared'
# The verify under the final name failing (1 unverified, 2 a cache setting): nothing held, the
# snapshot removed, hash_mismatch.
for v in 1 2; do
  rm -rf "$S1" "$R1"; echo "$v" >"$TMP/state/verify-rc"
  cpo || fail "the copy run with verify-snapshot exiting $v failed"
  jq -e '.code == "hash_mismatch" and (.reason | test("verify-snapshot"))' "$TMP/state/dist-reports" >/dev/null && [[ ! -e "$S1" && ! -e "$R1" ]] && no_leftovers ||
    fail "a verify-snapshot exit $v after the rename held the build or left it"
done
rm -f "$TMP/state/verify-rc"
pass 'each probe exit is reported with its code and redacted reason, leaving nothing; a second consecutive 4 is incompatible, a 4 then a 0 held; a failed verify after the rename holds nothing'

# A 404 to copy_failed is final: cleaned, a note, no error. Another failure is an error line, cleaned.
rm -rf "$S1" "$R1"; echo 3 >"$TMP/state/probe-rc"; echo 404 >"$TMP/state/dist-status"
cpo || fail 'the copy run with a 404 report failed'
grep -q '"errors":0' "$TMP/out" && grep -q 'retired or unknown' "$TMP/out" || fail 'a 404 to copy_failed is not final'
[[ ! -e "$S1" ]] && no_leftovers || fail 'a 404 to copy_failed left something'
echo 503 >"$TMP/state/dist-status"
cpo || fail 'the copy run with a 503 report failed'
grep -q '"agent":"error".*copy_failed report' "$TMP/out" && no_leftovers || fail 'a failed copy_failed report is not an error line, or left something'
rm -f "$TMP/state/dist-status" "$TMP/state/probe-rc"
# A dist copy whose record or manifest is not the build's: hash_mismatch, nothing probed.
jq '.manifest_hash = "sha256:'"$(printf 'f%.0s' {1..64})"'"' "$D1/template-record.json" >"$TMP/rec.x" && mv "$TMP/rec.x" "$D1/template-record.json"
cpo || fail 'the copy run of a mismatched record failed'
jq -e '.code == "hash_mismatch"' "$TMP/state/dist-reports" >/dev/null && [[ "$(probe_calls)" == 0 ]] && no_leftovers || fail 'a record of another build is not hash_mismatch'
# A manifest that is not the build's (its hash; the record the build's): hash_mismatch, nothing probed.
dist_make cpy-1 "$HC1"
printf '{"hash_version":2,"hash":"sha256:%s","guest_ram_mb":1}' "$(printf 'f%.0s' {1..64})" >"$D1/manifest.json"
cpo || fail 'the copy run of a mismatched manifest failed'
jq -e '.code == "hash_mismatch"' "$TMP/state/dist-reports" >/dev/null && [[ "$(probe_calls)" == 0 ]] && no_leftovers || fail 'a manifest of another build is not hash_mismatch'
# The dist copy unpublished while it was copied (cp copies, then the dist copy goes): copy_failed,
# nothing probed, nothing left.
dist_make cpy-1 "$HC1"
mkdir -p "$TMP/cpgone"
cat >"$TMP/cpgone/cp" <<'MOCK'
#!/usr/bin/env bash
/bin/cp "$@" || exit
if [[ "${!#}" == */.copy-* ]]; then rm -rf "${@: -2:1}"; fi
MOCK
chmod +x "$TMP/cpgone/cp"
PATH="$TMP/cpgone:$PATH" cpo || fail 'the copy run with the dist copy going failed'
jq -e '.code == "copy_failed" and (.reason | test("went or changed"))' "$TMP/state/dist-reports" >/dev/null && [[ "$(probe_calls)" == 0 && ! -e "$S1" ]] && no_leftovers ||
  fail "a dist copy that went during the copy is not copy_failed: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
# A record name that is not a plain .json name (it comes from shared storage): hash_mismatch, and
# nothing named by it touched, on the fresh path and in place.
dist_make cpy-1 "$HC1"
: >"$TMP/victim.tmp"
for n in '../../victim' '../../victim.json' 'a/b.json' '.hidden.json'; do
  rm -rf "$S1" "$R1"; printf '%s\n' "$n" >"$D1/template-record.name"
  cpo || fail "the copy run with record name $n failed"
  jq -e '.code == "hash_mismatch"' "$TMP/state/dist-reports" >/dev/null && [[ "$(probe_calls)" == 0 && ! -e "$S1" && -e "$TMP/victim.tmp" ]] && no_leftovers ||
    fail "a record name $n is not hash_mismatch, or something was touched"
done
mkdir -p "$S1"; cp "$D1/manifest.json" "$S1/"
cpo || fail 'the in-place run with a bad record name failed'
jq -e '.code == "hash_mismatch"' "$TMP/state/dist-reports" >/dev/null && [[ -e "$TMP/victim.tmp" && "$(probe_calls)" == 0 ]] || fail 'a bad record name in place is not hash_mismatch, or touched its path'
rm -rf "$S1" "$TMP/victim.tmp"
dist_make cpy-1 "$HC1"
# A microvm-worker from before -probe-restore: refused naming the upgrade, nothing copied.
printf '#!/usr/bin/env bash\necho "flag provided but not defined: -x" >&2\nexit 2\n' >"$TMP/old-worker"; chmod +x "$TMP/old-worker"
: >"$MOCK_LOG"; rm -f "$TMP/state/dist-reports"
PATH="$TMP/dfbin:$PATH" SBX_SHARED="$SH" SBX_WORKER_BIN="$TMP/old-worker" bash "$A" --once >"$TMP/out" 2>&1 || fail 'the copy run with an old worker failed'
jq -e '.code == "refused" and .reason == "microvm-worker has no -probe-restore (upgrade the host)"' "$TMP/state/dist-reports" >/dev/null && [[ ! -e "$S1" ]] && no_leftovers ||
  fail "an old microvm-worker is not refused naming the upgrade: $(cat "$TMP/state/dist-reports")"
# The worker id `probe` is refused: its slice is the probe's.
jq -n --arg h "$HC1" '{run: [{worker: "probe", buildId: $h}], stop: []}' >"$TMP/state/wanted-answer"
cpwo || fail 'the run naming worker probe failed'
grep -q 'a wanted worker id is malformed' "$TMP/out" || fail 'the worker id probe is not refused'
copy_wanted "$(copy_entry cpy-1 "$HC1")"
# The disk: free (100 GiB) less the copy's GiB rounded up (2) at the floor is allowed; below it, disk.
copy_wanted "$(copy_entry cpy-1 "$HC1" $((1073741824 + 1)))"
SBX_DISK_FLOOR_GB=99 cpo || fail 'the copy run below the floor failed'
jq -e '.code == "disk"' "$TMP/state/dist-reports" >/dev/null && [[ "$(probe_calls)" == 0 && ! -e "$S1" ]] && no_leftovers || fail 'a copy below the disk floor is not refused disk'
SBX_DISK_FLOOR_GB=98 cpo || fail 'the copy run at the floor failed'
[[ -f "$R1" && ! -s "$TMP/state/dist-reports" ]] || fail 'a copy that leaves exactly the floor is refused'
# Leftovers of a killed run (a .copy- dir, a marker) are swept at the start of the step, under the lock.
mkdir -p "$TMP/srv/snapshots/.copy-old-1" "$TMP/srv/copying"; : >"$TMP/srv/copying/${HC2#sha256:}"
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
touch "$TMP/state/locked-7"; cpo || fail 'the sweep run with the lock held failed'; rm -f "$TMP/state/locked-7"
[[ -d "$TMP/srv/snapshots/.copy-old-1" && -f "$TMP/srv/copying/${HC2#sha256:}" ]] || fail 'swept without the distribution lock'
cpo || fail 'the sweep run failed'
no_leftovers || fail 'a stale .copy- dir or marker was not swept'
# One copy per run: of two entries the second waits for the next run.
rm -rf "$S1" "$R1"; dist_make cpy-2 "$HC2"
copy_wanted "$(copy_entry cpy-1 "$HC1")" "$(copy_entry cpy-2 "$HC2")"
cpo || fail 'the two-copy run failed'
[[ -f "$R1" && ! -e "$TMP/srv/templates/cpy-2-rec.json" && "$(probe_calls)" == 1 ]] || fail 'more (or less) than one copy in a run'
grep -q 'waits for the next poll' "$TMP/out" || fail 'the waiting copy is not said'
cpo || fail 'the second two-copy run failed'
[[ -f "$TMP/srv/templates/cpy-2-rec.json" && "$(probe_calls)" == 1 ]] || fail 'the second copy did not run in the next run'
# Removal takes a build's copy leftovers with it.
mkdir -p "$TMP/srv/snapshots/.copy-cpy-1" "$TMP/srv/copying" "$TMP/srv/copy-probe-failed"
: >"$TMP/srv/copying/${HC1#sha256:}"; : >"$TMP/srv/copy-probe-failed/${HC1#sha256:}"
jq -n --arg h "$HC1" --arg w "$WC" '{run: [], stop: [], remove: [{worker: $w, buildId: $h}]}' >"$TMP/state/wanted-answer"
cpwo || fail 'the removal run failed'
[[ ! -e "$S1" && ! -e "$R1" && ! -e "$TMP/srv/snapshots/.copy-cpy-1" && ! -e "$TMP/srv/copying/${HC1#sha256:}" && ! -e "$TMP/srv/copy-probe-failed/${HC1#sha256:}" ]] ||
  fail 'removal left a copy leftover of the build'
# What this host's install would refuse is not copied (copy_guard), nothing probed or left: with
# egress credentials on, a snapshot that does not trust this host's CA (none recorded, or another
# host's) is incompatible, and a CA the host cannot read refused; this host's bounds
# (SBX_AGENT_MAX_GUEST_MB, SBX_AGENT_EGRESS=0) refused (retried, never counted as pending disk). The host's own CA, credentials off, or a
# record with egress false passes through and is held.
copy_wanted "$(copy_entry cpy-1 "$HC1")"
mkdir -p "$(dirname "$DROPIN")" "$TMP/egress"; : >"$DROPIN"
# The reason the agent reports is redacted, and redact masks a run of 12 digits, which a random
# fingerprint's hex holds now and then: the test CA is made again until its
# fingerprint holds none, so the reason below is reported whole.
FP=''
for _ in {1..20}; do
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=t \
    -keyout "$TMP/egress/ca.key" -out "$TMP/egress/ca.crt" >/dev/null 2>&1 || fail 'cannot make a test CA'
  FP="sha256:$(openssl x509 -in "$TMP/egress/ca.crt" -outform DER | sha256sum | cut -d' ' -f1)"
  ! grep -Eq '[0-9]{12}' <<<"$FP" && break
done
! grep -Eq '[0-9]{12}' <<<"$FP" || fail "no test CA in 20 whose fingerprint redact leaves whole: $FP"
dist_ca() { # dist_ca CA|'' [RECORD-JQ]: the dist copy of cpy-1 with that egress_ca_sha256, its record edited
  dist_make cpy-1 "$HC1"
  [[ -z "$1" ]] || { jq --arg c "$1" '.egress_ca_sha256 = $c' "$D1/manifest.json" >"$TMP/m.x" && mv "$TMP/m.x" "$D1/manifest.json"; }
  [[ -z "${2:-}" ]] || { jq "$2" "$D1/template-record.json" >"$TMP/m.x" && mv "$TMP/m.x" "$D1/template-record.json"; }
}
# cp, logged (cp-log), so a copy into .copy- can be told apart from none.
mkdir -p "$TMP/cplog"
printf '#!/usr/bin/env bash\nprintf "cp %%s\\n" "$*" >>"$MOCK_STATE/cp-log"\nexec /bin/cp "$@"\n' >"$TMP/cplog/cp"
chmod +x "$TMP/cplog/cp"
refused() { # refused CODE REASON-RE [VAR=VALUE...]: the copy run, with those set, is refused so before any bytes move
  rm -rf "$S1" "$R1" "$TMP/state/cp-log"
  ( export PATH="$TMP/cplog:$PATH"; [[ $# -le 2 ]] || export "${@:3}"; cpo ) || fail "the copy run refused $1 failed"
  ! grep -q -- '/\.copy-' "$TMP/state/cp-log" 2>/dev/null || fail "a copy refused $1 was copied first: $(cat "$TMP/state/cp-log")"
  jq -e --arg c "$1" --arg r "$2" '.code == $c and (.reason | test($r))' "$TMP/state/dist-reports" >/dev/null ||
    fail "want $1 /$2/: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
  [[ "$(probe_calls)" == 0 && ! -e "$S1" && ! -e "$R1" ]] && no_leftovers || fail "a copy refused $1 was probed, copied or held"
  ! grep -q '"agent":"error"' "$TMP/out" || fail "a copy refused $1 logged an error"
}
held_ok() { # held_ok WHAT [VAR=VALUE...]: the copy run, with those set, holds the build
  rm -rf "$S1" "$R1"
  ( [[ $# -le 1 ]] || export "${@:2}"; cpo ) || fail "the copy run ($1) failed"
  [[ -f "$R1" && ! -s "$TMP/state/dist-reports" && "$(probe_calls)" == 1 ]] || fail "a copy ($1) was not held: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
}
dist_ca ''
refused incompatible "^the snapshot does not trust this host's egress CA \\(its egress_ca_sha256 none, this host's $FP\\)"
dist_ca "sha256:$(printf '0%.0s' {1..64})"
refused incompatible "does not trust this host's egress CA .*rebuilt against an egress CA the hosts share"
dist_ca "$FP"
held_ok 'the host CA'
dist_ca '' '.egress = false'
held_ok 'a record with egress false'
mv "$TMP/egress/ca.crt" "$TMP/egress/ca.away"
dist_ca "$FP"
refused refused '^egress credentials are on but the host CA .* cannot be read'
mv "$TMP/egress/ca.away" "$TMP/egress/ca.crt"
rm -f "$DROPIN"
dist_ca ''
held_ok 'credentials off'
dist_ca '' '.guest_ram_mb = 4096'
refused refused '^template cpy guest_ram_mb 4096 is over SBX_AGENT_MAX_GUEST_MB 2048 on this host$' SBX_AGENT_MAX_GUEST_MB=2048
held_ok 'guest within SBX_AGENT_MAX_GUEST_MB' SBX_AGENT_MAX_GUEST_MB=4096
dist_ca ''
refused refused 'asks for egress and this host installs none' SBX_AGENT_EGRESS=0
# Checked again on the copied record: one that the copy changes (here, its guest) is refused after
# the copy, before the probe, the .copy- dir gone.
mkdir -p "$TMP/cpedit"
cat >"$TMP/cpedit/cp" <<'MOCK'
#!/usr/bin/env bash
/bin/cp "$@" || exit
d="${!#}"
if [[ "$d" == */.copy-* ]]; then jq '.guest_ram_mb = 4096' "$d/template-record.json" >"$d/r.x" && mv "$d/r.x" "$d/template-record.json"; fi
MOCK
chmod +x "$TMP/cpedit/cp"
dist_ca '' '.guest_ram_mb = 1024'
refused refused 'is over SBX_AGENT_MAX_GUEST_MB 2048' SBX_AGENT_MAX_GUEST_MB=2048 PATH="$TMP/cpedit:$PATH"
rm -rf "$TMP/units" "$TMP/egress" "$S1" "$R1"
dist_make cpy-1 "$HC1"
pass "a copy this host's install would refuse is not copied: another host's egress CA (or none) with credentials on is incompatible, an unreadable host CA and this host's bounds refused, checked again on the copied record; the host's CA, egress false and credentials off are held"

# A host that never built anything has no snapshots/ and no templates/ (template-build.sh makes
# them): the copy makes both, and holds the build.
copy_wanted "$(copy_entry cpy-1 "$HC1")"
rm -rf "$TMP/srv/snapshots" "$TMP/srv/templates" "$TMP/srv/copying" "$TMP/srv/copy-probe-failed"
cpo || fail 'the copy run on a host with no snapshots/ or templates/ failed'
[[ -f "$R1" && -f "$S1/manifest.json" && ! -s "$TMP/state/dist-reports" ]] && no_leftovers && grep -q '"errors":0' "$TMP/out" ||
  fail "a host with no snapshots/ or templates/ did not hold the copy: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
# A record that cannot be written: the snapshot goes with it, reported copy_failed (so it is retried
# after its backoff, not copied again at the next poll); nothing left.
rm -rf "$S1" "$R1"
mkdir -p "$TMP/cprec"
cat >"$TMP/cprec/cp" <<'MOCK'
#!/usr/bin/env bash
if [[ "${!#}" == */templates/*.tmp ]]; then echo 'cp: cannot create regular file: No space left on device' >&2; exit 1; fi
exec /bin/cp "$@"
MOCK
chmod +x "$TMP/cprec/cp"
PATH="$TMP/cprec:$PATH" cpo || fail 'the copy run with a failing record write failed'
jq -e --arg h "$HC1" '.event == "copy_failed" and .buildId == $h and .code == "copy_failed" and (.reason | test("^its template record could not be written: .*No space left"))' \
  "$TMP/state/dist-reports" >/dev/null || fail "a failed record write is not reported copy_failed: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
[[ ! -e "$S1" && ! -e "$R1" ]] && no_leftovers && [[ -z "$(ls "$TMP/srv/templates")" ]] || fail 'a failed record write left the snapshot, the record or a leftover'
pass 'a copy on a host with no snapshots/ or templates/ makes them and is held; a record that cannot be written takes the snapshot and is reported copy_failed'

# A name taken on this host, the snapshot directory (by another manifest) or the template record (by
# another build): refused, retried after its backoff but never counted as pending disk; nothing
# left, the taker untouched.
mkdir -p "$S1"; echo '{"other":true}' >"$S1/manifest.json"
cpo || fail 'the copy run over a taken snapshot directory failed'
jq -e '.code == "refused" and (.reason | test("^snapshot directory cpy-1 is taken on this host by another manifest$"))' "$TMP/state/dist-reports" >/dev/null &&
  [[ "$(<"$S1/manifest.json")" == '{"other":true}' && "$(probe_calls)" == 0 ]] || fail "a taken snapshot directory is not refused: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
rm -rf "$S1"
echo '{"taker":true}' >"$R1"
cpo || fail 'the copy run over a taken record name failed'
jq -e '.code == "refused" and (.reason | test("^template record .* is taken on this host by another build$"))' "$TMP/state/dist-reports" >/dev/null &&
  [[ "$(<"$R1")" == '{"taker":true}' && ! -e "$S1" ]] && no_leftovers || fail "a taken record name is not refused: $(cat "$TMP/state/dist-reports" 2>/dev/null)"
rm -f "$R1"
pass 'a snapshot directory or a template record name taken on this host is refused, the taker left as it is'

# A leftover that cannot be removed (an NFS .nfsXXXX silly-rename file, EIO) is an error line, never
# the end of the run (errexit): this host's temp copy in the dist, a stale .copy- dir, a stale
# marker's snapshot. The copy still runs and the run reaches its summary.
mkdir -p "$TMP/rmfail"
printf '#!/usr/bin/env bash\nfor a; do [[ "$a" != *stuck* ]] || { echo "rm: cannot remove $a: Device or resource busy" >&2; exit 1; }; done\nexec %s "$@"\n' \
  "$(command -v rm)" >"$TMP/rmfail/rm"
chmod +x "$TMP/rmfail/rm"
rm -rf "$S1" "$R1"
mkdir -p "$SH/dist/.tmp/host-1/stuck-1.9" "$TMP/srv/snapshots/.copy-stuck-1" "$TMP/srv/snapshots/stuck-2" "$TMP/srv/copying"
echo stuck-2 >"$TMP/srv/copying/${HC2#sha256:}"
copy_wanted "$(copy_entry cpy-1 "$HC1")"
PATH="$TMP/rmfail:$PATH" cpo || fail "a leftover that cannot be removed ended the run: $(tail -n 3 "$TMP/out")"
grep -q '"agent":"summary"' "$TMP/out" || fail 'the run with a leftover that cannot be removed did not reach its summary'
for t in "$SH/dist/.tmp/host-1/stuck-1.9" "$TMP/srv/snapshots/.copy-stuck-1" "$TMP/srv/snapshots/stuck-2"; do
  grep -q "\"agent\":\"error\",\"why\":\"cannot clear leftover $t\"" "$TMP/out" || fail "a leftover $t that cannot be removed is not an error line"
done
[[ -f "$R1" ]] || fail 'the copy did not run after a leftover that cannot be removed'
rm -rf "$SH/dist/.tmp/host-1" "$TMP/srv/snapshots/.copy-stuck-1" "$TMP/srv/snapshots/stuck-2" "$TMP/srv/copying"
pass 'a leftover the distribution step cannot remove is an error line: the copy runs and the run reaches its summary'

# Without SBX_SHARED, an entry is an error line.
copy_wanted "$(copy_entry cpy-1 "$HC1")"
: >"$MOCK_LOG"; SBX_WORKER_BIN="$TMP/bin/microvm-worker" bash "$A" --once >"$TMP/out" 2>&1 || fail 'the copy run without SBX_SHARED failed'
grep -q 'SBX_SHARED is not set' "$TMP/out" && [[ "$(probe_calls)" == 0 ]] || fail 'a copy without SBX_SHARED is not an error line'
rm -rf "$SH" "$TMP/srv/templates" "$TMP/srv/snapshots" "$TMP/srv/copying" "$TMP/srv/copy-probe-failed" "$TMP/state/dist-reports"
mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'a copy_failed 404 is final; a record of another build, or a record name that is not a plain .json name, is hash_mismatch; an old microvm-worker is refused; the worker id probe is refused; the disk floor is kept; stale leftovers are swept under the lock; one copy per run; removal takes copy leftovers'

# 27d. The fence report (host failover §6.4): with SBX_SHARED, the inventory carries `fence`: the
#      Ceph session settings (SBX_CEPH_SESSION_TIMEOUT_S, SBX_CEPH_SESSION_AUTOCLOSE_S,
#      SBX_CEPH_BLOCKLIST_ON_TIMEOUT 1/0 as true/false; an unset one left out) and the worker's terms
#      from microvm-worker -fence-times, run with the worker defaults (a failure, no binary or a line
#      that is not the five whole numbers -- an older worker's four included -- leaves those out, with an error line). Without SBX_SHARED,
#      no fence and no -fence-times. A bad setting is refused (exit 2) before any call.
mkdir -p "$SH"
rm -f "$TMP/state/fence-"*
fwo() { rm -f "$TMP/state/fence-env"; SBX_WORKER_BIN="${FWO_BIN-$TMP/bin/microvm-worker}" SBX_AGENT_BUNDLE="${FWO_BUNDLE-$TMP/cp-bundle}" \
  SBX_CEPH_SESSION_TIMEOUT_S="${FWO_T-60}" SBX_CEPH_SESSION_AUTOCLOSE_S="${FWO_A-300}" SBX_CEPH_BLOCKLIST_ON_TIMEOUT="${FWO_B-1}" wo; }
errs() { grep '"agent":"error"' "$TMP/out" | jq -r .why; }
fence_is() { jq -e --argjson f "$1" '.fence == $f' "$INV" >/dev/null || fail "$2: $(jq -c '.fence' "$INV")"; }
WT='"selfFenceS":60,"fsyncS":30,"detectS":40,"flushS":60,"freezeS":6'
# Without SBX_SHARED: no fence, the worker not asked.
fwo || fail 'the fence run without SBX_SHARED failed'
jq -e 'has("fence") | not' "$INV" >/dev/null || fail "the inventory has a fence without SBX_SHARED: $(cat "$INV")"
[[ ! -e "$TMP/state/fence-env" ]] || fail 'the worker was asked for its fence terms without SBX_SHARED'
# With it: the whole block, the worker run with the worker defaults.
SBX_SHARED="$SH" fwo || fail 'the fence run failed'
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,\"blocklistOnTimeout\":true,$WT}" 'the fence is not the settings and the worker'"'"'s terms'
# Only the unit's settings and the term lines reach a run (its env is env's argv, in the process
# list): none of the defaults' other keys.
grep -qx 'SH_VMM=firecracker' "$TMP/state/fence-env" && ! grep -q '^SH_WORKSPACE_IDLE=\|^RELAY_' "$TMP/state/fence-env" ||
  fail "-fence-times did not get only the unit's settings and the term lines of the worker defaults: $(grep '^SH_\|^RELAY_' "$TMP/state/fence-env")"
# The defaults' own term lines are read.
mkdir -p "$TMP/fence-bundle"
printf 'RELAY_ADDR=relay.example.invalid:443\nSH_EXEC_FSYNC_SECONDS=45\n' >"$TMP/fence-bundle/worker-defaults.env"
FWO_BUNDLE="$TMP/fence-bundle" SBX_SHARED="$SH" fwo || fail 'the fence run with a term in the worker defaults failed'
jq -e '.fence.fsyncS == 45' "$INV" >/dev/null || fail "a term in the worker defaults is not read: $(jq -c .fence "$INV")"
! grep -q '"agent":"error"' "$TMP/out" || fail 'a good fence report is an error line'
# 0 is false; an unset one is left out (each in turn).
FWO_B=0 SBX_SHARED="$SH" fwo || fail 'the fence run with blocklist 0 failed'
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,\"blocklistOnTimeout\":false,$WT}" 'SBX_CEPH_BLOCKLIST_ON_TIMEOUT=0 is not false'
FWO_T='' SBX_SHARED="$SH" fwo || fail 'the fence run without the session timeout failed'
fence_is "{\"sessionAutocloseS\":300,\"blocklistOnTimeout\":true,$WT}" 'an unset SBX_CEPH_SESSION_TIMEOUT_S is not left out'
FWO_A='' SBX_SHARED="$SH" fwo || fail 'the fence run without the autoclose failed'
fence_is "{\"sessionTimeoutS\":60,\"blocklistOnTimeout\":true,$WT}" 'an unset SBX_CEPH_SESSION_AUTOCLOSE_S is not left out'
FWO_B='' SBX_SHARED="$SH" fwo || fail 'the fence run without the blocklist setting failed'
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,$WT}" 'an unset SBX_CEPH_BLOCKLIST_ON_TIMEOUT is not left out'
# The worker cannot say: its terms left out, the Ceph ones kept, an error line (naming its last line).
CEPH='{"sessionTimeoutS":60,"sessionAutocloseS":300,"blocklistOnTimeout":true}'
echo 2 >"$TMP/state/fence-rc"; echo 'microvm-worker: -fence-times: SH_EXEC_FSYNC_SECONDS="x" must be a positive integer' >"$TMP/state/fence-err"
SBX_SHARED="$SH" fwo || fail 'the fence run with a failing -fence-times failed'
fence_is "$CEPH" 'a failing -fence-times does not leave the worker'"'"'s terms out'
errs | grep -q 'fence-times with .* exited 2 (.*SH_EXEC_FSYNC_SECONDS' || fail "a failing -fence-times is not an error line naming why: $(cat "$TMP/out")"
rm -f "$TMP/state/fence-rc" "$TMP/state/fence-err"
for bad in 'not json' '' "{$WT}{$WT}" "[{$WT}]" '{"selfFenceS":60,"fsyncS":30,"detectS":40,"freezeS":6}' '{"selfFenceS":60,"fsyncS":"30","detectS":40,"flushS":60,"freezeS":6}' '{"selfFenceS":0,"fsyncS":30,"detectS":40,"flushS":60,"freezeS":6}' '{"selfFenceS":1.5,"fsyncS":30,"detectS":40,"flushS":60,"freezeS":6}' '{"selfFenceS":60,"fsyncS":30,"detectS":40,"flushS":60,"freezeS":0}'; do
  printf '%s\n' "$bad" >"$TMP/state/fence-out"
  SBX_SHARED="$SH" fwo || fail "the fence run printing '$bad' failed"
  fence_is "$CEPH" "a -fence-times line '$bad' is not left out"
  errs | grep -qF "printed '$bad', not one JSON object" || fail "a -fence-times line '$bad' is not an error line saying what it printed: $(cat "$TMP/out")"
done
# An older worker's line of four, without freezeS (plan 4b D14): its terms left out, with an error
# line, so the host is not failed over until its bundle is upgraded; the five are reported, and
# freezeS is the worker's (the largest over the runs, as each term).
printf '{"selfFenceS":60,"fsyncS":30,"detectS":40,"flushS":60}\n' >"$TMP/state/fence-out"
SBX_SHARED="$SH" fwo || fail 'the fence run printing an older worker'"'"'s four terms failed'
fence_is "$CEPH" 'an older worker'"'"'s four terms are not left out'
errs | grep -qF 'not one JSON object of the five whole numbers' || fail "an older worker's four terms are not an error line: $(cat "$TMP/out")"
printf '{"selfFenceS":60,"fsyncS":30,"detectS":40,"flushS":60,"freezeS":7}\n' >"$TMP/state/fence-out"
SBX_SHARED="$SH" fwo || fail 'the fence run printing five terms failed'
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,\"blocklistOnTimeout\":true,\"selfFenceS\":60,\"fsyncS\":30,\"detectS\":40,\"flushS\":60,\"freezeS\":7}" 'the worker'"'"'s freezeS is not reported'
! grep -q '"agent":"error"' "$TMP/out" || fail 'five good terms are an error line'
rm -f "$TMP/state/fence-out"
# Two lines, one object each: not one object.
printf '%s\n%s\n' "{$WT}" "{$WT}" >"$TMP/state/fence-out"
SBX_SHARED="$SH" fwo || fail 'the fence run printing two objects failed'
fence_is "$CEPH" 'two -fence-times objects are not left out'
grep -q '"agent":"error".*not one JSON object' "$TMP/out" || fail 'two -fence-times objects are not an error line'
# 60.0 is read as the whole number 60.
printf '{"selfFenceS":60.0,"fsyncS":30,"detectS":40,"flushS":60,"freezeS":6}\n' >"$TMP/state/fence-out"
SBX_SHARED="$SH" fwo || fail 'the fence run printing 60.0 failed'
grep -q '"selfFenceS":60,' "$INV" || fail "60.0 is not reported as 60: $(jq -c .fence "$INV")"
rm -f "$TMP/state/fence-out"
# Each installed worker's env too ($SBX_ENV_DIR/workers/<id>.env over the unit's settings): each
# term the largest; a longer one raises the report, a shorter one never lowers it; one that the
# worker refuses leaves the five out, with an error line naming its file. The agent's own
# environment never reaches a run.
FW="$TMP/workers/sbx_fence_1.env" FW2="$TMP/workers/sbx_fence_2.env"
# An operator's worker env (no --token-file) holds its SANDBOX_TOKEN: it never reaches a run, nor any
# other key but the two terms.
printf 'RELAY_ADDR=relay.example.invalid:443\nSANDBOX_TOKEN=%s\nSH_WORKSPACE_IDLE=900\nSH_WORKER_SELF_FENCE_SECONDS=300\n' "$(printf 'f%.0s' {1..64})" >"$FW"
SBX_SHARED="$SH" fwo || fail 'the fence run with a longer worker T_self failed'
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,\"blocklistOnTimeout\":true,\"selfFenceS\":300,\"fsyncS\":30,\"detectS\":40,\"flushS\":60,\"freezeS\":6}" 'a worker env with a longer T_self does not raise the report'
grep -qx 'SH_WORKER_SELF_FENCE_SECONDS=300' "$TMP/state/fence-env" && grep -qx 'SH_VMM=firecracker' "$TMP/state/fence-env" ||
  fail "-fence-times did not run with the worker's term over the unit's settings: $(grep '^SH_' "$TMP/state/fence-env")"
! grep -q 'SANDBOX_TOKEN\|ffffffffffffffff\|^SH_WORKSPACE_IDLE=\|^RELAY_' "$TMP/state/fence-env" ||
  fail "a worker env's token or another of its keys reached -fence-times: $(grep 'SANDBOX\|^SH_\|^RELAY_' "$TMP/state/fence-env")"
printf 'SH_WORKER_SELF_FENCE_SECONDS=20\nSH_EXEC_FSYNC_SECONDS=90\n' >"$FW2"
SBX_SHARED="$SH" fwo || fail 'the fence run with a shorter worker T_self failed'
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,\"blocklistOnTimeout\":true,\"selfFenceS\":300,\"fsyncS\":90,\"detectS\":40,\"flushS\":60,\"freezeS\":6}" 'a shorter T_self lowered the report, or a longer T_fsync did not raise it'
rm -f "$FW"
# The shorter one as the only worker env (a fresh SBX_ENV_DIR, no other workers): the defaults' 60 holds.
FE="$TMP/fence-env-dir"
rm -rf "$FE"; mkdir -p "$FE/workers"
printf 'SH_WORKER_SELF_FENCE_SECONDS=20\nSH_EXEC_FSYNC_SECONDS=90\n' >"$FE/workers/sbx_fence_9.env"
SBX_ENV_DIR="$FE" SBX_SHARED="$SH" fwo || fail 'the fence run with only the shorter worker failed'
[[ "$(grep -c '^SH_WORKER_SELF_FENCE_SECONDS=20$' "$TMP/state/fence-env")" == 1 && "$(grep -c '^SH_VMM=' "$TMP/state/fence-env")" == 2 ]] ||
  fail "the fresh SBX_ENV_DIR's run is not the defaults and the one worker: $(grep '^SH_' "$TMP/state/fence-env")"
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,\"blocklistOnTimeout\":true,\"selfFenceS\":60,\"fsyncS\":90,\"detectS\":40,\"flushS\":60,\"freezeS\":6}" 'a worker env with a shorter T_self lowered the report below the defaults'
rm -rf "$FE"
SH_WORKER_SELF_FENCE_SECONDS=900 SH_EXEC_FSYNC_SECONDS=900 SBX_SHARED="$SH" fwo || fail 'the fence run with the terms in the agent env failed'
fence_is "{\"sessionTimeoutS\":60,\"sessionAutocloseS\":300,\"blocklistOnTimeout\":true,\"selfFenceS\":60,\"fsyncS\":90,\"detectS\":40,\"flushS\":60,\"freezeS\":6}" 'the agent'"'"'s own environment reached -fence-times'
# SH_RELAY_LIVENESS (host failover §6.4) is a term line too: a worker env's reaches its run, and
# only that run; the agent's own never reaches one. detectS is the largest, so 15 needs every run's.
SH_RELAY_LIVENESS=1 SBX_SHARED="$SH" fwo || fail 'the fence run with SH_RELAY_LIVENESS in the agent env failed'
jq -e '.fence.detectS == 40' "$INV" >/dev/null && ! grep -q '^SH_RELAY_LIVENESS=' "$TMP/state/fence-env" ||
  fail "the agent's own SH_RELAY_LIVENESS reached -fence-times: $(jq -c .fence "$INV")"
FE="$TMP/fence-env-dir"
rm -rf "$FE"; mkdir -p "$FE/workers" "$TMP/fence-live-bundle"
printf 'SH_WORKSPACE_IDLE=900\nSH_RELAY_LIVENESS=1\n' >"$FE/workers/sbx_fence_9.env"
SBX_ENV_DIR="$FE" SBX_SHARED="$SH" fwo || fail 'the fence run with a worker that requires the frames failed'
[[ "$(grep -c '^SH_RELAY_LIVENESS=1$' "$TMP/state/fence-env")" == 1 ]] && ! grep -q '^SH_WORKSPACE_IDLE=' "$TMP/state/fence-env" ||
  fail "a worker env's SH_RELAY_LIVENESS did not reach its run alone: $(grep '^SH_' "$TMP/state/fence-env")"
jq -e '.fence.detectS == 40' "$INV" >/dev/null || fail "one worker's 15 lowered the defaults' detectS 40: $(jq -c .fence "$INV")"
printf 'RELAY_ADDR=relay.example.invalid:443\nSH_RELAY_LIVENESS=1\n' >"$TMP/fence-live-bundle/worker-defaults.env"
FWO_BUNDLE="$TMP/fence-live-bundle" SBX_ENV_DIR="$FE" SBX_SHARED="$SH" fwo || fail 'the fence run with the frames required everywhere failed'
jq -e '.fence.detectS == 15' "$INV" >/dev/null || fail "frames required by the defaults and every worker do not report detectS 15: $(jq -c .fence "$INV")"
printf 'SH_RELAY_LIVENESS=2\n' >"$FE/workers/sbx_fence_9.env"
FWO_BUNDLE="$TMP/fence-live-bundle" SBX_ENV_DIR="$FE" SBX_SHARED="$SH" fwo || fail 'the fence run with a bad SH_RELAY_LIVENESS failed'
fence_is "$CEPH" 'a worker env with SH_RELAY_LIVENESS=2 does not leave the worker'"'"'s terms out'
rm -rf "$FE" "$TMP/fence-live-bundle"
printf 'SH_EXEC_FSYNC_SECONDS=x\n' >"$FW2"
SBX_SHARED="$SH" fwo || fail 'the fence run with a broken worker env failed'
fence_is "$CEPH" 'a broken worker env does not leave the worker'"'"'s terms out'
errs | grep -qF -- "-fence-times with $FW2 exited 2" || fail "a broken worker env is not an error line naming it: $(cat "$TMP/out")"
rm -f "$FW2"
FWO_BIN="$TMP/no-such-worker" SBX_SHARED="$SH" fwo || fail 'the fence run with no worker binary failed'
fence_is "$CEPH" 'no worker binary does not leave the worker'"'"'s terms out'
grep -q '"agent":"error".*no worker binary' "$TMP/out" || fail 'no worker binary is not an error line'
# None of the settings and no worker: an empty fence.
FWO_T='' FWO_A='' FWO_B='' FWO_BIN="$TMP/no-such-worker" SBX_SHARED="$SH" fwo || fail 'the bare fence run failed'
fence_is '{}' 'a host with no settings and no worker does not send an empty fence'
# The stopped-worker watch's bound (plan 4c D11): stopWatchS, from the watch's own heartbeat
# ($SBX_SHARED_STATE/watch.beat, {"at":N,"stopWatchS":S}), only while sbx-shared-watch.service is
# active and the beat is 0 to 5 s old by the agent's clock (MOCK_NOW pins it); watch --times is never
# asked. Not active: left out, no error line (the control plane reads the fence incomplete: failover
# off). Active with a stale beat (a watch wedged in its loop), none, one from the future, or one whose
# at or stopWatchS is not whole seconds: left out, an error line naming the heartbeat.
FULL='"sessionTimeoutS":60,"sessionAutocloseS":300,"blocklistOnTimeout":true,'"$WT"
BEAT="$SBX_SHARED_STATE/watch.beat"
mkdir -p "$SBX_SHARED_STATE"
beat() { printf '{"at":%s,"stopWatchS":%s}\n' "$1" "${2:-12}" >"$BEAT"; }
bwo() { rm -f "$TMP/state/shared-calls"; MOCK_NOW=1000000 SBX_SHARED="$SH" fwo; }
touch "$TMP/state/active-sbx-shared-watch.service"
beat 1000000
bwo || fail 'the fence run with the watch active failed'
fence_is "{$FULL,\"stopWatchS\":12}" "the watch's bound is not reported while its unit is active and its beat fresh"
! grep -q '"agent":"error"' "$TMP/out" || fail "the watch's bound is an error line: $(cat "$TMP/out")"
beat 999995 32
bwo || fail 'the fence run with a 5 s old beat failed'
fence_is "{$FULL,\"stopWatchS\":32}" "a beat 5 s old is not fresh, or its own bound (32) is not the one reported"
for c in '999994:is 6 s old' '1000001:is -1 s old' 'x:does not parse' 'sw0:does not parse' 'sw15:does not parse' 'swstr:does not parse' 'nosw:does not parse' 'none:no heartbeat at'; do
  case "${c%%:*}" in
  none) rm -f "$BEAT" ;;
  x) echo '{"at":"soon","stopWatchS":12}' >"$BEAT" ;;
  sw0) beat 1000000 0 ;;
  sw15) beat 1000000 1.5 ;;
  swstr) beat 1000000 '"12"' ;;
  nosw) echo '{"at":1000000}' >"$BEAT" ;;
  *) beat "${c%%:*}" ;;
  esac
  bwo || fail "the fence run with the beat ${c%%:*} failed"
  fence_is "{$FULL}" "an active watch with the beat ${c%%:*} is reported"
  errs | grep -qF "sbx-shared-watch.service is active but" && errs | grep -qF "${c#*:}" ||
    fail "an active watch with the beat ${c%%:*} is not an error line naming its heartbeat: $(cat "$TMP/out")"
done
beat 1000000
rm -f "$TMP/state/active-sbx-shared-watch.service"
bwo || fail 'the fence run with the watch not active failed'
fence_is "{$FULL}" "the watch's bound is reported while its unit is not active"
! grep -q '"agent":"error"' "$TMP/out" || fail "a watch not active is an error line: $(cat "$TMP/out")"
grep -q 'systemctl is-active --quiet sbx-shared-watch.service' "$MOCK_LOG" || fail "the watch's unit was not asked: $(grep systemctl "$MOCK_LOG")"
! grep -q '^watch' "$TMP/state/shared-calls" 2>/dev/null || fail 'watch --times was asked'
rm -f "$BEAT"
# Bad settings refused (exit 2) before any call, naming the variable.
for kv in SBX_CEPH_SESSION_TIMEOUT_S=0 SBX_CEPH_SESSION_TIMEOUT_S=060 SBX_CEPH_SESSION_TIMEOUT_S=60.0 SBX_CEPH_SESSION_AUTOCLOSE_S=300.0 SBX_CEPH_SESSION_TIMEOUT_S=1.5 SBX_CEPH_SESSION_TIMEOUT_S='60 ' \
  SBX_CEPH_SESSION_AUTOCLOSE_S=0 SBX_CEPH_SESSION_AUTOCLOSE_S=-300 SBX_CEPH_SESSION_AUTOCLOSE_S=5m \
  SBX_CEPH_BLOCKLIST_ON_TIMEOUT=2 SBX_CEPH_BLOCKLIST_ON_TIMEOUT=true SBX_CEPH_BLOCKLIST_ON_TIMEOUT=yes; do
  : >"$MOCK_LOG"
  rc=0; env "$kv" SBX_SHARED="$SH" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] && grep -q "${kv%%=*} must" "$TMP/out" || fail "accepted $kv (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $kv"
done
rm -rf "$SH"
pass 'with SBX_SHARED the inventory carries fence: the Ceph session settings (an unset one left out, blocklist 1/0 as true/false) and the worker'"'"'s -fence-times terms, each the largest over the worker defaults and every installed worker'"'"'s env, never the agent'"'"'s own (a failure, no binary or output other than one JSON object of five whole numbers, an older worker'"'"'s four included, leaves them out, with an error line naming the env file or the output); stopWatchS from the watch'"'"'s heartbeat only while sbx-shared-watch.service is active and the beat is 0-5 s old (not active: left out, no error line; active with a stale, missing, future or malformed beat: left out, an error line); none without SBX_SHARED; a bad setting is refused before any call'

# 27e. The shared root's gate and report (host failover §6.7, plan 4b D8, D11): with SBX_SHARED, each
#      inventory first runs sbx-shared-root.sh check, in a scope of its own (systemd-run --scope), its
#      output a file (a child it abandons in D state holds neither the run nor the agent's unit), then
#      reports its status as sharedRoot (a failed or unparsable status, or an unknown state: left out,
#      an error line). Activation starts a shared worker (SH_WORKSPACE_SHARED neither empty nor 0 in
#      its env file) only while status says ok, saying so in one `held` line per state, and an unshared
#      one whatever the state. Without SBX_SHARED, the script is never called. The script's settings
#      are checked with its ranges, 0 refused for its bounds, before any call.
SH="$TMP/shared"
mkdir -p "$SH"
rm -f "$TMP/state/active-"* "$TMP/state/shared-"* "$TMP/shared-state/.agent-held" "$TMP/state/systemd-run-calls" "$TMP/workers/"*.env
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
INV="$TMP/state/POST_v1_hosts_host-1_inventory"
swo() { rm -f "$TMP/state/shared-calls" "$TMP/state/systemd-run-calls"; SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$SH" wo; }
calls() { tr '\n' ' ' <"$TMP/state/shared-calls" 2>/dev/null; }
held_lines() { grep -c '"agent":"held"' "$TMP/out" || true; }
# Without SBX_SHARED: neither check nor status, no sharedRoot.
rm -f "$TMP/state/shared-calls"
wo || fail 'the run without SBX_SHARED failed'
[[ ! -e "$TMP/state/shared-calls" ]] || fail "the shared root's script was called without SBX_SHARED: $(calls)"
jq -e 'has("sharedRoot") | not' "$INV" >/dev/null || fail "the inventory has sharedRoot without SBX_SHARED: $(cat "$INV")"
# With it: one check, in its own scope, with the settings the script reads, before the status the
# inventory reports; its lines are passed through. Each run checks again.
swo || fail 'the shared run failed'
[[ "$(calls)" == 'check status status ' ]] || fail "not one check, then the inventory's status and the gate's: $(calls)"
grep -Eqx -- "--scope --quiet --collect --unit=sbx-shared-check-[0-9]+-[0-9]+-1 --description=sbx shared root check \(host-agent.sh\) -- $TMP/bin/sbx-shared-root check" \
  "$TMP/state/systemd-run-calls" || fail "the check is not run in a scope of its own: $(cat "$TMP/state/systemd-run-calls" 2>/dev/null)"
for kv in "SBX_SHARED=$SH" SBX_HOST_ID=host-1 "SBX_ENV_DIR=$TMP" "SBX_SRV=$TMP/srv"; do
  grep -qxF -- "$kv" "$TMP/state/shared-check-env" || fail "the check did not get $kv"
done
grep -qxF '{"sharedRoot":"check","mock":true}' "$TMP/out" || fail "the check's lines are not passed through: $(cat "$TMP/out")"
jq -e '.sharedRoot == {"state":"ok","since":1}' "$INV" >/dev/null || fail "the inventory's sharedRoot is not the status: $(jq -c .sharedRoot "$INV")"
! grep -q '"agent":"error"' "$TMP/out" || fail 'a healthy shared root is an error line'
swo || fail 'the second shared run failed'
[[ "$(calls)" == 'check status status ' ]] || fail "the second run did not check again: $(calls)"
# Each state as status says it, its reason kept (an empty one left out, another field dropped).
for st in '{"state":"stale","since":5,"reason":"processes_left: sbx-worker@sbx_gs1.service"}' '{"state":"recovering","since":7,"reason":"fence: sbx_gs1: storage_lost"}' \
  '{"state":"unreachable","since":9,"reason":"not_mounted: no network mount holds /srv/cx"}'; do
  printf '%s\n' "$st" >"$TMP/state/shared-status"
  swo || fail "the run with status $st failed"
  jq -e --argjson s "$st" '.sharedRoot == $s' "$INV" >/dev/null || fail "status $st is reported as $(jq -c .sharedRoot "$INV")"
done
printf '{"state":"ok","since":3,"reason":"","extra":1}\n' >"$TMP/state/shared-status"
swo || fail 'the run with an extra field failed'
jq -e '.sharedRoot == {"state":"ok","since":3}' "$INV" >/dev/null || fail "an empty reason or an extra field is reported: $(jq -c .sharedRoot "$INV")"
# A status that fails or prints anything else: sharedRoot {state:"unknown",since,reason}, an error line.
echo 1 >"$TMP/state/shared-status-rc"
swo || fail 'the run with a failing status failed'
unknown() { jq -e --arg r "$1" '(.sharedRoot | keys) == ["reason","since","state"] and .sharedRoot.state == "unknown" and (.sharedRoot.since | type) == "number" and (.sharedRoot.reason | contains($r))' "$INV" >/dev/null; }
unknown 'status exited 1' || fail "a failed status is not reported unknown: $(jq -c .sharedRoot "$INV")"
errs | grep -q '^shared root: sbx-shared-root.sh status exited 1 (sbx-shared-root: status failed)' || fail "a failed status is not an error line: $(cat "$TMP/out")"
rm -f "$TMP/state/shared-status-rc"
for bad in 'not json' '{"state":"unknown"}' '{"state":"gone","since":1}' '{"state":"ok"}' '{"state":"ok","since":-1}' '{"state":"ok","since":1.5}' \
  '{"state":"ok","since":1}{"state":"ok","since":1}' '["ok"]' ''; do
  printf '%s\n' "$bad" >"$TMP/state/shared-status"
  swo || fail "the run with status '$bad' failed"
  unknown 'status printed' || fail "status '$bad' is not reported unknown: $(jq -c .sharedRoot "$INV")"
  errs | grep -qF "status printed '$bad" || fail "status '$bad' is not an error line saying what it printed: $(cat "$TMP/out")"
done
rm -f "$TMP/state/shared-status"
# A check that fails is an error line; the status is still read and reported.
echo 2 >"$TMP/state/shared-check-rc"
swo || fail 'the run with a failing check failed'
errs | grep -q '^shared root: sbx-shared-root.sh check exited 2' || fail "a failed check is not an error line: $(cat "$TMP/out")"
jq -e '.sharedRoot.state == "ok"' "$INV" >/dev/null || fail 'a failed check left the status out'
rm -f "$TMP/state/shared-check-rc"
# No script: an error line, sharedRoot unknown, no shared worker started (below, the gate).
SBX_SHARED_ROOT_SCRIPT="$TMP/no-such-script" swo || fail 'the run with no script failed'
errs | grep -qF "shared root: no sbx-shared-root.sh at $TMP/no-such-script" || fail "a missing script is not an error line: $(cat "$TMP/out")"
unknown 'no sbx-shared-root.sh' || fail "no script is not reported unknown: $(jq -c .sharedRoot "$INV")"
# A check scope still active (a probe stuck in D state): this check is skipped, one error line naming
# it, the status still read and reported; so at most one stuck probe per host.
printf 'sbx-shared-check-1-2-3.scope loaded active running sbx shared root check (host-agent.sh)\n' >"$TMP/state/scopes"
swo || fail 'the run with a stuck check scope failed'
[[ "$(calls)" == 'status status ' ]] || fail "a check ran beside a stuck one: $(calls)"
[[ "$(errs | grep -c 'sbx-shared-check-1-2-3.scope is still active')" == 1 ]] || fail "the skipped check is not one error line naming the scope: $(cat "$TMP/out")"
grep -q 'systemctl list-units --type=scope --state=active --no-legend --plain --no-pager sbx-shared-check-\*.scope' "$MOCK_LOG" || fail "the scopes are not listed: $(grep list-units "$MOCK_LOG")"
jq -e '.sharedRoot.state == "ok"' "$INV" >/dev/null || fail 'the status is not reported beside a skipped check'
rm -f "$TMP/state/scopes"
# No systemd-run: the check runs as it is, with one warning line, once (the state directory keeps it).
rm -rf "$TMP/shared-state"
SBX_SYSTEMD_RUN=no-such-systemd-run swo || fail 'the run without systemd-run failed'
[[ "$(calls)" == 'check status status ' && ! -e "$TMP/state/systemd-run-calls" ]] || fail "the check did not run without systemd-run: $(calls)"
[[ "$(grep -c '"agent":"warning".*systemd-run' "$TMP/out")" == 1 ]] || fail "no systemd-run is not one warning line: $(cat "$TMP/out")"
SBX_SYSTEMD_RUN=no-such-systemd-run swo || fail 'the second run without systemd-run failed'
! grep -q '"agent":"warning"' "$TMP/out" || fail 'the no-systemd-run warning was said again'
# A probe the check leaves stuck (a child holding its output, blocked until released) does not hold
# the run: it ends, the inventory sent; then the child is released.
mkfifo "$TMP/state/shared-check-stuck"
swo || fail 'the run with a stuck probe failed'
jq -e '.sharedRoot.state == "ok"' "$INV" >/dev/null || fail 'the run with a stuck probe sent no inventory'
[[ "$(calls)" == 'check status status ' ]] || fail "the run with a stuck probe did not finish: $(calls)"
exec 4>"$TMP/state/shared-check-stuck"; exec 4>&-
rm -f "$TMP/state/shared-check-stuck"
pass 'with SBX_SHARED each inventory runs sbx-shared-root.sh check in a scope of its own, with its settings, its lines passed through and a stuck child holding nothing, then reports its status as sharedRoot (reason kept, other fields dropped); a failed or unparsable status, an unknown state or no script reports it unknown, with since and a reason, and an error line; a failed check is an error line; without SBX_SHARED nothing is called'

# The gate: sbx_gs1 is shared, sbx_gu1 is not (SH_WORKSPACE_SHARED=0); both installed, both wanted.
printf 'SH_WORKSPACE_ROOT=%s/workspaces/sbx_gs1\nSH_WORKSPACE_SHARED=1\n' "$SH" >"$TMP/workers/sbx_gs1.env"
printf 'SH_WORKSPACE_ROOT=%s/workspaces/sbx_gu1\nSH_WORKSPACE_SHARED=0\n' "$TMP/srv" >"$TMP/workers/sbx_gu1.env"
printf '{"run":[{"worker":"sbx_gs1","buildId":"sha256:gs1"},{"worker":"sbx_gu1","buildId":"sha256:gu1"}],"stop":[],"starting":[]}' >"$TMP/state/wanted-answer"
rm -f "$TMP/state/active-"* "$TMP/state/worker-reports" "$TMP/srv/start-times"
started() { grep -c "^systemctl start sbx-worker@$1.service$" "$MOCK_LOG" || true; }
printf '{"state":"stale","since":5,"reason":"processes_left: sbx-worker@sbx_gs1.service"}\n' >"$TMP/state/shared-status"
swo || fail 'the stale gate run failed'
[[ "$(started sbx_gs1)" == 0 ]] || fail 'started a shared worker behind a stale shared root'
[[ "$(started sbx_gu1)" == 1 ]] || fail 'did not start an unshared worker behind a stale shared root'
[[ "$(held_lines)" == 1 ]] || fail "the held worker is not said once: $(cat "$TMP/out")"
grep '"agent":"held"' "$TMP/out" | jq -e '.workers == ["sbx_gs1"] and .sharedRoot.state == "stale" and (.sharedRoot.reason | test("processes_left"))' >/dev/null ||
  fail "the held line does not name the worker and the state: $(grep '"agent":"held"' "$TMP/out")"
grep -q '"sharedHeld":1' "$TMP/out" || fail 'the held worker is not counted in the summary'
! jq -e 'select(.buildId == "sha256:gs1")' "$TMP/state/worker-reports" >/dev/null 2>&1 || fail 'the held worker was reported to the control plane'
swo || fail 'the second stale gate run failed'
[[ "$(started sbx_gs1)" == 0 ]] || fail 'started a shared worker behind a stale shared root on the second run'
[[ "$(held_lines)" == 0 ]] || fail 'the held worker was said again in the same state'
grep -q '"sharedHeld":1' "$TMP/out" || fail 'the held worker is not counted in the second summary'
# Another state is said again; then ok starts it at once, and a later closed gate is said anew.
printf '{"state":"unreachable","since":9,"reason":"not_mounted"}\n' >"$TMP/state/shared-status"
swo || fail 'the unreachable gate run failed'
[[ "$(started sbx_gs1)" == 0 && "$(held_lines)" == 1 ]] || fail 'a new state did not hold the shared worker and say so once'
rm -f "$TMP/state/shared-status"
swo || fail 'the ok gate run failed'
[[ "$(started sbx_gs1)" == 1 ]] || fail 'the first run after ok did not start the shared worker'
[[ "$(held_lines)" == 0 ]] && ! grep -q '"sharedHeld"' "$TMP/out" || fail 'an open gate held something'
[[ ! -e "$TMP/shared-state/.agent-held" ]] || fail 'ok did not reset the held memory'
rm -f "$TMP/state/active-sbx-worker@sbx_gs1.service"
printf '{"state":"unreachable","since":11,"reason":"not_mounted"}\n' >"$TMP/state/shared-status"
swo || fail 'the second unreachable episode run failed'
[[ "$(started sbx_gs1)" == 0 && "$(held_lines)" == 1 ]] || fail 'an unreachable root after ok was not said again'
[[ "$(cat "$TMP/shared-state/.agent-held")" == unreachable && ! -e "$TMP/srv/shared-held" ]] || fail 'the held memory is not kept on /run (SBX_SHARED_STATE)'
# 7: a start that returns 0 with the unit not active (its ExecCondition found the gate closed since
# the status was read) is held, not reported attached.
rm -f "$TMP/state/shared-status" "$TMP/shared-state/.agent-held" "$TMP/state/worker-reports"
touch "$TMP/state/start-skipped-sbx-worker@sbx_gs1.service"
swo || fail 'the skipped start run failed'
[[ "$(started sbx_gs1)" == 1 ]] || fail 'the ok gate did not try the start'
! grep -q '"agent":"started","worker":"sbx_gs1"' "$TMP/out" && ! jq -e 'select(.buildId == "sha256:gs1")' "$TMP/state/worker-reports" >/dev/null 2>&1 ||
  fail 'a start its gate skipped was reported attached'
grep '"agent":"held"' "$TMP/out" | jq -e '.workers == ["sbx_gs1"]' >/dev/null || fail "a start its gate skipped is not held: $(cat "$TMP/out")"
grep -qxF 'systemctl show -p ConditionResult --value sbx-worker@sbx_gs1.service' "$MOCK_LOG" || fail 'the skip was not read from ConditionResult'
rm -f "$TMP/state/start-skipped-sbx-worker@sbx_gs1.service" "$TMP/shared-state/.agent-held" "$TMP/state/worker-reports"
# A start that ran and whose worker has exited already (inactive, its conditions met: a crash, or a
# fence's exit) is a start, not a skip: reported attached, not held.
touch "$TMP/state/start-exited-sbx-worker@sbx_gs1.service"
swo || fail 'the exited start run failed'
grep -q '"agent":"started","worker":"sbx_gs1"' "$TMP/out" || fail "a start that ran and exited was not reported started: $(cat "$TMP/out")"
! grep -q '"agent":"held"' "$TMP/out" || fail "a start that ran and exited was held as a skip: $(cat "$TMP/out")"
rm -f "$TMP/state/start-exited-sbx-worker@sbx_gs1.service" "$TMP/state/active-sbx-worker@sbx_gs1.service"
printf '{"state":"stale","since":11,"reason":"recovery_stuck"}\n' >"$TMP/state/shared-status"
# Any value but empty or 0 is shared (the janitor's fail-safe rule).
sed 's/^SH_WORKSPACE_SHARED=1$/SH_WORKSPACE_SHARED=yes/' "$TMP/workers/sbx_gs1.env" >"$TMP/gs1.env" && mv "$TMP/gs1.env" "$TMP/workers/sbx_gs1.env"
swo || fail 'the yes gate run failed'
[[ "$(started sbx_gs1)" == 0 ]] || fail 'SH_WORKSPACE_SHARED=yes was not held'
# A status that cannot be read (no script, unparsable) holds it too; without SBX_SHARED nothing is held.
rm -f "$TMP/state/shared-status"
SBX_SHARED_ROOT_SCRIPT="$TMP/no-such-script" swo || fail 'the no-script gate run failed'
[[ "$(started sbx_gs1)" == 0 ]] || fail 'started a shared worker with no status to read'
printf 'garbage\n' >"$TMP/state/shared-status"
swo || fail 'the garbage gate run failed'
[[ "$(started sbx_gs1)" == 0 ]] || fail 'started a shared worker on an unparsable status'
wo || fail 'the gate run without SBX_SHARED failed'
[[ "$(started sbx_gs1)" == 1 && "$(held_lines)" == 0 ]] || fail 'held a worker without SBX_SHARED'
rm -f "$TMP/state/shared-status" "$TMP/state/active-"* "$TMP/workers/"*.env "$TMP/shared-state/.agent-held" "$TMP/srv/start-times"
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'a shared worker starts only while the shared root says ok (held, said once per state, counted, never reported), the first run after ok starts it; an unshared one starts whatever the state; an unreadable status holds it; without SBX_SHARED nothing is held'

# The settings: shared-root.sh's ranges (SBX_SHARED_STALE_S 45 at least: above the worker unit's
# TimeoutStopSec=30 and a margin), 0 refused for its bounds (its test seam), and the fstab file
# checked (never its key printed), each refused (exit 2) before any call.
FS="$TMP/shared.fstab"
printf 'mon1:6789:/volumes/cx %s ceph name=sbx,secret=KEYMARKER,noauto 0 0\n' "$SH" >"$FS"; chmod 600 "$FS"
SBX_SHARED_FSTAB="$FS" SBX_SHARED_STALE_S=600 SBX_SHARED_PROBE_S=30 SBX_SHARED_CUT_S=30 SBX_SHARED_MOUNT_S=120 SBX_SHARED_RETRY_S=0 SBX_SHARED_PROBE_FAIL_S=600 swo ||
  fail "good shared root settings were refused: $(cat "$TMP/out")"
SBX_SHARED_STALE_S=45 SBX_SHARED_PROBE_S=1 SBX_SHARED_CUT_S=1 SBX_SHARED_MOUNT_S=1 SBX_SHARED_RETRY_S=3600 SBX_SHARED_STOPPED_S=2 SBX_SHARED_PROBE_FAIL_S=0 swo || fail "the lowest bounds were refused: $(cat "$TMP/out")"
SBX_SHARED_STOPPED_S=30 swo || fail "the watch's highest bound was refused: $(cat "$TMP/out")"
for kv in SBX_SHARED_STOPPED_S=0 SBX_SHARED_STOPPED_S=1 SBX_SHARED_STOPPED_S=31 SBX_SHARED_STOPPED_S=010 SBX_SHARED_STOPPED_S=x SBX_SHARED_STALE_S=0 SBX_SHARED_STALE_S=44 SBX_SHARED_STALE_S=601 SBX_SHARED_STALE_S=060 SBX_SHARED_STALE_S=1.5 SBX_SHARED_STALE_S=x \
  SBX_SHARED_PROBE_S=0 SBX_SHARED_PROBE_S=31 SBX_SHARED_PROBE_S=05 SBX_SHARED_CUT_S=0 SBX_SHARED_CUT_S=31 \
  SBX_SHARED_MOUNT_S=0 SBX_SHARED_MOUNT_S=121 SBX_SHARED_RETRY_S=3601 SBX_SHARED_RETRY_S=01 SBX_SHARED_RETRY_S=-1 \
  SBX_SHARED_PROBE_FAIL_S=601 SBX_SHARED_PROBE_FAIL_S=060 SBX_SHARED_PROBE_FAIL_S=-1 SBX_SHARED_PROBE_FAIL_S=x; do
  : >"$MOCK_LOG"
  rc=0; env "$kv" SBX_SHARED="$SH" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] && grep -q "${kv%%=*} must be whole seconds" "$TMP/out" || fail "accepted $kv (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $kv"
done
grep -q '0 is shared-root.sh.s test seam' <(env SBX_SHARED_PROBE_S=0 SBX_SHARED="$SH" bash "$A" --wanted-only 2>&1) || fail 'a 0 bound is refused without saying why'
! grep -q 'test seam' <(env SBX_SHARED_STOPPED_S=0 SBX_SHARED="$SH" bash "$A" --wanted-only 2>&1) || fail "the watch's 0 is refused as a test seam (it is not one)"
printf 'mon1:6789:/volumes/cx %s ceph name=sbx,secret=KEYMARKER 0 0\nmon1:/x /mnt/y ceph name=sbx 0 0\n' "$SH" >"$TMP/two.fstab"
printf 'nfs1:/export %s nfs4 rw 0 0\n' "$SH" >"$TMP/nfs.fstab"
printf 'mon1:6789:/volumes/cx %s/elsewhere ceph name=sbx,secret=KEYMARKER 0 0\n' "$TMP" >"$TMP/away.fstab"
printf '# nothing\n' >"$TMP/empty.fstab"
cp "$FS" "$TMP/open.fstab"; chmod 600 "$TMP/two.fstab" "$TMP/nfs.fstab" "$TMP/away.fstab" "$TMP/empty.fstab"; chmod 644 "$TMP/open.fstab"
for f in shared.fstab "$TMP/no-such.fstab" "$TMP" "$TMP/open.fstab" "$TMP/two.fstab" "$TMP/nfs.fstab" "$TMP/away.fstab" "$TMP/empty.fstab"; do
  : >"$MOCK_LOG"
  rc=0; SBX_SHARED_FSTAB="$f" SBX_SHARED="$SH" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] && grep -q 'SBX_SHARED_FSTAB' "$TMP/out" || fail "accepted SBX_SHARED_FSTAB=$f (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing SBX_SHARED_FSTAB=$f"
  ! grep -q KEYMARKER "$TMP/out" || fail "the refusal of SBX_SHARED_FSTAB=$f printed the key"
done
grep -q 'mode 0600' <(SBX_SHARED_FSTAB="$TMP/open.fstab" SBX_SHARED="$SH" bash "$A" --wanted-only 2>&1) || fail 'a 0644 fstab is refused without naming the mode'
rc=0; SBX_SHARED_FSTAB="$FS" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 2 ]] && grep -q 'SBX_SHARED_FSTAB is set without SBX_SHARED' "$TMP/out" || fail "accepted SBX_SHARED_FSTAB without SBX_SHARED (rc $rc)"
rm -f "$FS" "$TMP/"{two,nfs,away,empty,open}.fstab
rm -rf "$SH"
pass "the shared root's settings are checked with shared-root.sh's ranges (0 refused for its bounds) and its fstab rules, before any call, never printing the key"

# 28. Template auto-install (self-serve templates §3.3, §8.1): SBX_AGENT_INSTALL (0 or 1, default 0) and
#     SBX_AGENT_BUNDLE (default $SBX_ENV_DIR/host-agent). With 1, a build gets --build-tag (the first 12
#     hex after "b-" of its handle) and its record is <id>-<tag>.json, and the inventory says
#     agentInstall true; with 0, neither, as before. 2, or 1 without the bundle's worker-defaults.env,
#     is refused (exit 2) before any call.
cp "$TMP/template-build.orig" "$TMP/bin/template-build"
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots"; mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
rm -f "$TMP/state/active-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
mkdir -p "$TMP/host-agent"
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
INV="$TMP/state/POST_v1_hosts_host-1_inventory"
job ''
SBX_AGENT_INSTALL=1 SBX_AGENT_INSTALL_ONLY='*' run || fail 'the agent-install build poll failed'
grep -q -- '^build .* --build-tag 0123456789ab' "$MOCK_LOG" || fail 'SBX_AGENT_INSTALL=1: the build did not get --build-tag 0123456789ab'
jq -e '.event == "built" and (.templateRecord | fromjson | .snapshot == "django-django-11133-0123456789ab")' "$R" >/dev/null ||
  fail "SBX_AGENT_INSTALL=1: the built report does not carry the record <id>-0123456789ab.json: $(cat "$R")"
[[ -f "$TMP/srv/templates/django-django-11133-0123456789ab.json" ]] || fail 'no record named by the build tag'
jq -e '.limits.agentInstall == true' "$INV" >/dev/null || fail "SBX_AGENT_INSTALL=1: agentInstall is not true: $(jq -c .limits "$INV")"
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots"; mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
job ''
run || fail 'the default build poll failed'
grep -q -- '--build-tag' "$MOCK_LOG" && fail 'SBX_AGENT_INSTALL unset: the build got --build-tag'
jq -e '.event == "built" and (.templateRecord | fromjson | .snapshot == "django-django-11133-3d3e705ff379")' "$R" >/dev/null ||
  fail 'SBX_AGENT_INSTALL unset: the built report does not carry the digest-named record'
jq -e '.limits.agentInstall == false' "$INV" >/dev/null || fail 'SBX_AGENT_INSTALL unset: agentInstall is not false'
SBX_AGENT_INSTALL=0 run || fail 'the SBX_AGENT_INSTALL=0 poll failed'
jq -e '.limits.agentInstall == false' "$INV" >/dev/null || fail 'SBX_AGENT_INSTALL=0: agentInstall is not false'
for bad in 'SBX_AGENT_INSTALL=2' 'SBX_AGENT_INSTALL=yes' "SBX_AGENT_INSTALL=1 SBX_AGENT_BUNDLE=$TMP/no-bundle"; do
  : >"$MOCK_LOG"
  # shellcheck disable=SC2086 # word-split on purpose: one or two assignments
  rc=0; env $bad bash "$A" --once >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted $bad (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $bad"
done
grep -q 'worker-defaults.env' "$TMP/out" || fail 'the missing bundle refusal does not name worker-defaults.env'
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots"; mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
printf '{"builds":[]}' >"$TMP/state/claim-answer"
pass 'with SBX_AGENT_INSTALL=1 builds with --build-tag and reports agentInstall true; without, as before; refuses a bad SBX_AGENT_INSTALL or a missing host bundle'

# 29. api_status: the answer's HTTP status on stdout (000 with no answer) and its body in OUT_FILE, with
#     api()'s flags but -f, so a 403 worker_tokens_off can be told from another refusal.
sed '$d' "$A" >"$TMP/agent-lib.sh" # all but the last line, `main "$@"`: the functions only
[[ "$(tail -n 1 "$A")" == 'main "$@"' ]] || fail 'the agent no longer ends with main "$@"'
api_status_of() { # api_status_of OUT_FILE: api_status of a token request, as the agent makes it
  (
    # shellcheck disable=SC1091 # the agent's functions, written above
    . "$TMP/agent-lib.sh"
    HDR="$TMP/hdr-test"
    (umask 077 && printf 'Authorization: Bearer %s\n' "$TOKEN" >"$HDR")
    api_status POST /v1/hosts/host-1/workers/sbx_tpl_a_0123456789ab/token '' "$1"
  )
}
rm -f "$TMP/state/token-"*; : >"$MOCK_LOG"
[[ "$(api_status_of "$TMP/ans")" == 200 ]] || fail 'api_status of a 200 is not 200'
jq -e '.token | test("^[^.]+[.][^.]+[.][^.]+$")' "$TMP/ans" >/dev/null || fail 'api_status did not keep the 200 body'
grep -q -- '-fsS' "$MOCK_LOG" && fail 'api_status called curl with -f'
grep -q -- "--max-time 60 --proto =https .*-H @$TMP/hdr-test -X POST .*-o $TMP/ans -w %{http_code} https://cp.example.invalid/v1/hosts/host-1/workers/sbx_tpl_a_0123456789ab/token" "$MOCK_LOG" ||
  fail "api_status's curl flags: $(cat "$MOCK_LOG")"
printf 403 >"$TMP/state/token-status"; echo '{"error":"worker_tokens_off"}' >"$TMP/state/token-answer"
[[ "$(api_status_of "$TMP/ans")" == 403 ]] || fail 'api_status of a 403 is not 403'
jq -e '.error == "worker_tokens_off"' "$TMP/ans" >/dev/null || fail 'api_status did not keep the 403 body'
printf 000 >"$TMP/state/token-status"; rm -f "$TMP/state/token-answer"
[[ "$(api_status_of "$TMP/ans" 2>/dev/null)" == 000 ]] || fail 'api_status with no answer is not 000'
[[ ! -s "$TMP/ans" ]] || fail 'api_status with no answer left a body'
rm -f "$TMP/state/token-"*
pass 'api_status prints the status (000 with no answer) and keeps the body, with api() flags but -f'

# 30. An agent with SBX_AGENT_INSTALL=0 reports not_installed and requests no token: a run worker of a
#     build it holds and has not installed is refused, as before.
HA="sha256:$(printf 'a%.0s' {1..64})" WA=sbx_tpl_a_0123456789ab
rm -rf "$TMP/srv/templates" "$TMP/srv/snapshots"; mkdir -p "$TMP/srv/templates" "$TMP/srv/snapshots"
rm -f "$TMP/state/active-"* "$TMP/workers/"* "$TMP/manifest" "$TMP/srv/start-times" "$TMP/srv/start-seconds"
rm -rf "$TMP/srv/install-failed"
snapfiles "$TMP/srv/snapshots/tpl-a-0123456789ab" 4096
jq -n --arg h "$HA" --arg w "$WA" '{schema: "moca-sbx-template/1", id: "tpl-a", worker: $w, snapshot: "tpl-a-0123456789ab", manifest_hash: $h, egress: false}' \
  >"$TMP/srv/templates/tpl-a-0123456789ab.json"
jq -n --arg h "$HA" --arg w "$WA" '{run: [{template: "tpl-a", buildId: $h, worker: $w}], stop: [], starting: []}' >"$TMP/state/wanted-answer"
W="$TMP/state/POST_v1_hosts_host-1_workers_report"
SBX_AGENT_INSTALL=0 wo || fail 'the SBX_AGENT_INSTALL=0 run failed'
jq -e --arg h "$HA" '.event == "refused" and .buildId == $h and .code == "not_installed" and (.reason | test("not installed"))' "$W" >/dev/null ||
  fail "SBX_AGENT_INSTALL=0: not reported not_installed: $(cat "$W" 2>/dev/null)"
[[ ! -e "$TMP/state/token-requests" ]] || fail 'SBX_AGENT_INSTALL=0 requested a worker token'
grep -q '^install-host ' "$MOCK_LOG" && fail 'SBX_AGENT_INSTALL=0 ran install-host.sh'
pass 'an agent with SBX_AGENT_INSTALL=0 reports not_installed and requests no token'

# 31-37. The agent installs a `run` worker it does not have (self-serve templates §4.1, §10), with
#     SBX_AGENT_INSTALL=1: a worker token from the control plane into $SBX_ENV_DIR/workers/<id>.token
#     (0600), then install-host.sh --agent, counted as a start. The build tpl-a, its worker WA and its
#     record (egress false) as in 30.
ai_setup() { # ai_setup EGRESS: no worker installed, nothing failed, the wanted state runs WA
  rm -f "$TMP/state/active-"* "$TMP/workers/"* "$TMP/manifest" "$TMP/srv/start-times" "$TMP/srv/start-seconds" \
    "$TMP/state/token-"* "$TMP/state/install-fail" "$TMP/state/installed-token-"*
  rm -rf "$TMP/srv/install-failed"
  snapfiles "$TMP/srv/snapshots/tpl-a-0123456789ab" 4096
  jq -n --arg h "$HA" --arg w "$WA" --argjson e "$1" '{schema: "moca-sbx-template/1", id: "tpl-a", worker: $w, snapshot: "tpl-a-0123456789ab", manifest_hash: $h, egress: $e}' \
    >"$TMP/srv/templates/tpl-a-0123456789ab.json"
  jq -n --arg h "$HA" --arg w "$WA" '{run: [{template: "tpl-a", buildId: $h, worker: $w}], stop: [], starting: []}' >"$TMP/state/wanted-answer"
}
# ai: one --wanted-only run with SBX_AGENT_INSTALL=1; token-requests and worker-reports are this run's.
# The host's bounds (60, below) default here to the widest, any template and egress allowed, unless set.
ai() {
  rm -f "$TMP/state/token-requests" "$TMP/state/worker-reports"; : >"$TMP/state/worker-reports"
  SBX_AGENT_INSTALL=1 SBX_AGENT_INSTALL_ONLY="${SBX_AGENT_INSTALL_ONLY-*}" SBX_AGENT_EGRESS="${SBX_AGENT_EGRESS-1}" wo
}
reports() { jq -rs --arg h "${1:-$HA}" 'map(select(.buildId == $h) | .event) | join(" ")' "$TMP/state/worker-reports"; }
TF="$TMP/workers/$WA.token"
INSTALL_ARGV="install-host --agent $TMP/host-agent --token-file $TF --snapshot tpl-a-0123456789ab --no-wait"

# 31. installs a run worker it doesn't have, counted as a start (the clock pinned, ahead of the real
#     one: the times file's issuedAt is the agent's, its expiresAt the control plane's, and the next
#     run, on the real clock, is well before half life)
ai_setup false
MOCK_NOW=3000000000 ai || fail 'the install run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] || fail "the token request: $(cat "$TMP/state/token-requests" 2>/dev/null)"
grep -q "curl .*-X POST .*https://cp.example.invalid/v1/hosts/host-1/workers/$WA/token" "$MOCK_LOG" || fail 'the token route was not called'
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV --no-egress" ]] || fail "install-host.sh's argv: $(grep '^install-host ' "$MOCK_LOG")"
[[ "$(cat "$TMP/state/installed-token-mode-$WA")" == 600 && "$(mode_of "$TF")" == 600 ]] || fail 'the token file is not 0600'
[[ "$(cat "$TMP/state/installed-token-$WA")" =~ ^[^.]+[.][^.]+[.]sig-$WA-[0-9]+$ ]] || fail 'install-host.sh did not find the token in the token file'
[[ "$(mode_of "$TF.times")" == 600 ]] || fail 'the token times file is not 0600'
read -r t_iss t_exp <"$TF.times"
[[ "$t_iss" == 3000000000 && "$t_exp" == 3000001000 ]] || fail "the token times: $(cat "$TF.times")"
[[ "$(reports)" == 'installed attached' ]] || fail "the reports: $(reports)"
grep -q "\"agent\":\"installed\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the install is not said'
grep -q '"started":1,.*"errors":0,"installed":1' "$TMP/out" || fail 'the install is not counted as a start and an install'
grep -q "^$WA"$'\t' "$TMP/srv/start-times" || fail 'the install is not in the start book'
ls "$TMP/workers/"*.tmp >/dev/null 2>&1 && fail 'a temp file was left'
grep -q -- "$(cat "$TF")" "$TMP/out" "$MOCK_LOG" && fail 'the worker token reached argv or output'
# The next run: installed (env file, both lines), running: no token request, no install.
ai || fail 'the run after the install failed'
[[ ! -e "$TMP/state/token-requests" ]] || fail 'requested a token for an installed worker'
grep -q '^install-host ' "$MOCK_LOG" && fail 'installed an installed worker again'
# egress true: no --no-egress.
ai_setup true
ai || fail 'the egress install run failed'
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV" ]] || fail "install-host.sh's argv for an egress build: $(grep '^install-host ' "$MOCK_LOG")"
# SBX_START_CONCURRENCY=1 with another start pending: the operator's worker sbx_op_1, first in `run`,
# takes the slot; the install waits (queued), and asks for no token.
ai_setup false
: >"$TMP/workers/sbx_op_1.env"
jq -n --arg h "$HA" --arg w "$WA" '{run: [{template: "op", buildId: "sha256:op", worker: "sbx_op_1"}, {template: "tpl-a", buildId: $h, worker: $w}], stop: [], starting: []}' \
  >"$TMP/state/wanted-answer"
SBX_START_CONCURRENCY=1 ai || fail 'the one-slot run failed'
grep -q 'systemctl start sbx-worker@sbx_op_1.service' "$MOCK_LOG" || fail 'the pending start did not take the slot'
[[ ! -e "$TMP/state/token-requests" ]] && ! grep -q '^install-host ' "$MOCK_LOG" || fail 'installed with no start slot'
grep -q '"startQueued":1' "$TMP/out" || fail 'the install was not queued'
pass "installs a run worker it doesn't have, counted as a start"

# 32. with a worker_tokens_off answer, no install is tried (§10; SBX_AGENT_INSTALL=0 is case 30)
ai_setup false
printf 403 >"$TMP/state/token-status"; echo '{"error":"worker_tokens_off","message":"this deployment does not issue worker tokens"}' >"$TMP/state/token-answer"
ai || fail 'the worker_tokens_off run failed'
grep -q '^install-host ' "$MOCK_LOG" && fail 'installed with worker tokens off'
jq -e --arg h "$HA" '.event == "refused" and .buildId == $h and .code == "worker_tokens_off" and .reason == "worker not installed: the control plane issues no worker tokens"' "$W" >/dev/null ||
  fail "a worker_tokens_off answer is not refused worker_tokens_off: $(cat "$W")"
[[ "$(reports)" == refused ]] || fail "worker_tokens_off reported more than a refusal: $(reports)"
[[ ! -e "$TF" && ! -e "$TMP/srv/install-failed/$WA" ]] || fail 'worker_tokens_off wrote a token or a back-off'
grep -q '"errors":0' "$TMP/out" || fail 'worker_tokens_off counted an error'
pass 'with a worker_tokens_off answer, no install is tried'

# 33. refuses no_record when no template record matches
ai_setup false
jq -n --arg h "$HA" '{schema: "moca-sbx-template/1", id: "tpl-a", worker: "sbx_tpl_a_ffffffffffff", snapshot: "tpl-a-0123456789ab", manifest_hash: $h, egress: false}' \
  >"$TMP/srv/templates/tpl-a-0123456789ab.json"
ai || fail 'the no-record run failed'
jq -e --arg h "$HA" '.event == "refused" and .buildId == $h and .code == "no_record" and .reason == "no template record for this build on this host"' "$W" >/dev/null ||
  fail "no matching record is not refused no_record: $(cat "$W")"
[[ ! -e "$TMP/state/token-requests" ]] && ! grep -q '^install-host ' "$MOCK_LOG" || fail 'tried an install with no record'
pass 'refuses no_record when no template record matches'

# 34. reports install_failed with the redacted last error, and retries no sooner than 300 s
ai_setup false
echo 'the relay CA check failed for relay.internal.example/ca.crt at 10.1.2.3' >"$TMP/state/install-fail"
MOCK_NOW=1000000 ai || fail 'the failing install run failed'
[[ "$(reports)" == install_failed ]] || fail "a failed install's reports: $(reports)"
jq -e --arg h "$HA" '.event == "install_failed" and .buildId == $h and (.reason | startswith("deploy/sbx/install-host.sh: the relay CA check failed for "))' "$W" >/dev/null ||
  fail "the install_failed reason: $(cat "$W")"
! grep -q 'internal\.example\|10\.1\.2\.3\|everything it wrote' "$W" || fail "the reason is not redacted, or is the rollback line: $(cat "$W")"
[[ -f "$TMP/srv/install-failed/$WA" && "$(mode_of "$TMP/srv/install-failed/$WA")" == 600 ]] || fail 'no 0600 back-off file'
[[ "$(cut -f1 "$TMP/srv/install-failed/$WA")" == 1000000 ]] || fail "the back-off file: $(cat "$TMP/srv/install-failed/$WA")"
grep -q '"errors":1,"installed":0' "$TMP/out" || fail 'a failed install is not an error'
rm -f "$TMP/state/install-fail"
MOCK_NOW=1000060 ai || fail 'the +60 s run failed'
[[ ! -e "$TMP/state/token-requests" ]] && ! grep -q '^install-host ' "$MOCK_LOG" || fail 'retried an install 60 s after it failed'
grep -q "{\"agent\":\"waiting\",\"worker\":\"$WA\",\"why\":\"install failed 60 s ago; retried after 300 s\"}" "$TMP/out" || fail 'the back-off is not said'
[[ -z "$(reports)" ]] || fail "the back-off reported: $(reports)"
MOCK_NOW=1000301 ai || fail 'the +301 s run failed'
grep -q '^install-host --agent' "$MOCK_LOG" || fail 'did not retry 301 s after the failure'
[[ "$(reports)" == 'installed attached' && ! -e "$TMP/srv/install-failed/$WA" ]] || fail 'the retry did not install, or kept the back-off'
# A refusal in install-host.sh's validation (before its rollback trap) leaves the token the agent
# just wrote: the agent removes it and its times, as the worker was never installed (review #1163).
ai_setup false
echo 'the snapshot has no manifest' >"$TMP/state/install-refuse"
ai || fail 'the refused-install run failed'
rm -f "$TMP/state/install-refuse"
[[ "$(reports)" == install_failed ]] || fail "a refused install's reports: $(reports)"
[[ ! -e "$TF" && ! -e "$TF.times" ]] || fail 'a refused install left the worker token or its times on disk'
pass 'an install refused before its rollback leaves no worker token behind'
# A token refusal other than worker_tokens_off is an install failure too, backed off.
ai_setup false
printf 404 >"$TMP/state/token-status"; echo '{"error":"unknown_build","message":"no registered build has this worker"}' >"$TMP/state/token-answer"
ai || fail 'the token-refused run failed'
jq -e '.event == "install_failed" and .reason == "token refused: 404 unknown_build"' "$W" >/dev/null || fail "a refused token: $(cat "$W")"
grep -q '^install-host ' "$MOCK_LOG" && fail 'installed without a token'
[[ -f "$TMP/srv/install-failed/$WA" ]] || fail 'a refused token wrote no back-off'
MOCK_NOW="$(($(cut -f1 "$TMP/srv/install-failed/$WA") + 10))" ai || fail 'the run after a 404 token refusal failed'
grep -q '"why":"install failed 10 s ago; retried after 300 s"' "$TMP/out" || fail "a 404 token refusal's back-off is not said as an install failure: $(grep waiting "$TMP/out")"
pass 'reports install_failed with the redacted last error, and retries no sooner than 300 s'

# 35. an agent-installing line with no agent-installed line counts as not installed
ai_setup false
: >"$TMP/workers/$WA.env"; printf 'agent-installing %s\n' "$WA" >"$TMP/manifest"
ai || fail 'the half-installed run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] && grep -q '^install-host --agent' "$MOCK_LOG" || fail 'a half-done install was not installed again'
grep -q "^agent-installed $WA " "$TMP/manifest" || fail 'the reinstall did not complete'
pass 'an agent-installing line with no agent-installed line counts as not installed'

# 36. a token file with no env file is reinstalled (the agent died between the token and the install)
ai_setup false
(umask 077 && printf 'old.token.x' >"$TF")
ai || fail 'the token-only run failed'
grep -q '^install-host --agent' "$MOCK_LOG" || fail 'a token file with no env file was not reinstalled'
[[ "$(cat "$TMP/state/installed-token-$WA")" != old.token.x ]] || fail 'the old token file was not replaced'
pass 'a token file with no env file is reinstalled'

# 37. never touches an operator's worker: an env file and no agent lines means no token request and no
#     install, only the start and stop the agent always does.
ai_setup false
: >"$TMP/workers/$WA.env"
ai || fail "the operator's worker run failed"
[[ ! -e "$TMP/state/token-requests" ]] && ! grep -q '^install-host ' "$MOCK_LOG" || fail "tried to install over an operator's worker"
grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" || fail "the operator's worker was not started"
[[ "$(reports)" == attached ]] || fail "the operator's worker reports: $(reports)"
jq -n --arg h "$HA" --arg w "$WA" '{run: [], stop: [{template: "tpl-a", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"
ai || fail "the operator's worker stop run failed"
grep -q "systemctl stop sbx-worker@$WA.service" "$MOCK_LOG" || fail "the operator's worker was not stopped"
pass "never touches an operator's worker"

# The removal of an agent-installed build also drops its back-off file and token times.
ai_setup false
ai || fail 'the install before removal failed'
systemctl stop "sbx-worker@$WA.service" >/dev/null
mkdir -p "$TMP/srv/install-failed"; printf '1\tx\n' >"$TMP/srv/install-failed/$WA"
jq -n --arg h "$HA" --arg w "$WA" '{run: [], stop: [], remove: [{template: "tpl-a", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"
ai || fail 'the removal of an agent-installed build failed'
grep -q "\"agent\":\"removed\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the agent-installed build was not removed'
[[ ! -e "$TF" && ! -e "$TF.times" && ! -e "$TMP/srv/install-failed/$WA" ]] || fail 'the removal left the token, its times or the back-off file'
pass 'the removal of a build drops its back-off file and token times'

# 38-41. Token renewal at half life (self-serve templates §4.3): each agent-installed worker that is
#     installed, whose build the host holds, and whose .token.times (`<issuedAt> <expiresAt>`) says half
#     its life is gone gets a new token, both files replaced; any refusal leaves them, with an error line.
renew_setup() { # an installed, running WA whose token was issued at 0 and expires at 1000
  ai_setup false
  ai || fail 'the install before renewal failed'
  printf '0 1000\n' >"$TF.times"
  rm -f "$TMP/state/token-"*
  cp "$TF" "$TMP/token.before"
}
# 38. renews a token at half life
renew_setup
MOCK_NOW=499 ai || fail 'the 499 run failed'
[[ ! -e "$TMP/state/token-requests" ]] || fail 'renewed before half life'
cmp -s "$TF" "$TMP/token.before" || fail 'the token changed before half life'
MOCK_NOW=500 ai || fail 'the 500 run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] || fail 'did not renew at half life'
[[ "$(cat "$TF")" == *".sig-$WA-500" && "$(cat "$TF.times")" == '500 1500' ]] || fail "the renewed files: $(cat "$TF.times")"
[[ "$(mode_of "$TF")" == 600 && "$(mode_of "$TF.times")" == 600 ]] || fail 'the renewed files are not 0600'
grep -q "\"agent\":\"renewed\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the renewal is not said'
grep -q '^install-host ' "$MOCK_LOG" && fail 'a renewal reinstalled the worker'
[[ -z "$(reports)" ]] || fail "a renewal reported: $(reports)"
grep -q -- "$(cat "$TF")" "$TMP/out" "$MOCK_LOG" && fail 'the renewed token reached argv or output'
# A missing times file is due now.
rm -f "$TF.times"
MOCK_NOW=600 ai || fail 'the no-times run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" && "$(cat "$TF.times")" == '600 1600' ]] || fail 'a missing times file was not renewed'
pass 'renews a token at half life'

# 39. a refusal leaves the old token
renew_setup
printf 403 >"$TMP/state/token-status"
MOCK_NOW=700 ai || fail 'the refused renewal run failed'
cmp -s "$TF" "$TMP/token.before" && [[ "$(cat "$TF.times")" == '0 1000' ]] || fail 'a refused renewal changed the token'
grep -q "\"agent\":\"error\",\"why\":\"token renewal for $WA refused: 403 forbidden; the old token stays\"" "$TMP/out" || fail 'a refused renewal is not said'
[[ -z "$(reports)" ]] || fail "a refused renewal reported: $(reports)"
pass 'a refusal leaves the old token'

# 40. the control plane unreachable leaves the old token and says so, once per run
renew_setup
printf 000 >"$TMP/state/token-status"
MOCK_NOW=700 ai || fail 'the unreachable renewal run failed'
cmp -s "$TF" "$TMP/token.before" && [[ "$(cat "$TF.times")" == '0 1000' ]] || fail 'an unreachable renewal changed the token'
[[ "$(grep -c "token renewal for $WA refused: 000 no_answer; the old token stays" "$TMP/out")" == 1 ]] || fail 'an unreachable renewal is not said once'
grep -q 'systemctl stop' "$MOCK_LOG" && fail 'an unreachable renewal stopped the worker'
[[ -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'the worker no longer runs'
rm -f "$TMP/state/token-status"
MOCK_NOW=715 ai || fail 'the run after an unreachable renewal failed'
[[ "$(cat "$TF.times")" == '715 1715' ]] || fail 'the next run did not retry the renewal'
pass 'the control plane unreachable leaves the old token and says so'

# 41. does not renew an operator's worker, or one whose build the host no longer holds
ai_setup false
: >"$TMP/workers/$WA.env"
(umask 077 && printf 'op.token.x' >"$TF" && printf '0 1000\n' >"$TF.times")
MOCK_NOW=900 ai || fail "the operator's worker renewal run failed"
[[ ! -e "$TMP/state/token-requests" ]] || fail "renewed an operator's worker's token"
renew_setup
rm -f "$TMP/srv/templates/tpl-a-0123456789ab.json"
MOCK_NOW=900 ai || fail 'the unheld renewal run failed'
[[ ! -e "$TMP/state/token-requests" ]] || fail 'renewed the token of a build the host no longer holds'
pass "does not renew an operator's worker, or one whose build the host no longer holds"

# 42. The units name the host bundle directory (where setup.sh's worker-defaults.env and relay-ca.crt
#     go) and install-host.sh, which the agent installs and removes workers with.
for u in sbx-host-agent.service sbx-host-agent-wanted.service; do
  grep -qx 'Environment=SBX_AGENT_BUNDLE=/etc/sbx/host-agent' "$SRC/deploy/sbx/$u" || fail "$u does not set SBX_AGENT_BUNDLE=/etc/sbx/host-agent"
  grep -qx 'Environment=SBX_INSTALL_HOST=/srv/sbx/src/deploy/sbx/install-host.sh' "$SRC/deploy/sbx/$u" || fail "$u does not set SBX_INSTALL_HOST"
done
pass 'the host agent units name the host bundle directory and install-host.sh'

# 42b. The template host agent's unit is not delegated: build-snapshot.sh binds a build's scope to the
#      caller only when the leaf of its cgroup is a .service (BindsTo), so builds run in a delegated
#      sub-cgroup would silently lose the binding and outlive the agent.
! grep -q '^Delegate=' "$SRC/deploy/sbx/sbx-host-agent.service" || fail 'sbx-host-agent.service sets Delegate=, so a build would not be bound to it'
pass 'the template host agent unit is not delegated, so its builds stay bound to it'

# 43. Hardening. install-host.sh gets no stdin: one that reads it cannot eat activation's run list, so
#     a second run worker after an install is still processed.
ai_setup false
: >"$TMP/workers/sbx_op_1.env"
jq -n --arg h "$HA" --arg w "$WA" '{run: [{template: "tpl-a", buildId: $h, worker: $w}, {template: "op", buildId: "sha256:op", worker: "sbx_op_1"}], stop: [], starting: []}' \
  >"$TMP/state/wanted-answer"
touch "$TMP/state/install-reads-stdin"
ai || fail 'the stdin-reading install run failed'
rm -f "$TMP/state/install-reads-stdin"
grep -q '^install-host --agent' "$MOCK_LOG" || fail 'the install did not run'
grep -q 'systemctl start sbx-worker@sbx_op_1.service' "$MOCK_LOG" || fail 'an install-host.sh that reads stdin ate the rest of the run list'
pass 'install-host.sh gets no stdin: the run list after an install is still processed'

# 44. A back-off stamped in the future (the clock went back) counts as expired: the install is tried,
#     and no negative wait is printed.
ai_setup false
mkdir -p "$TMP/srv/install-failed"; printf '1000100\tx\n' >"$TMP/srv/install-failed/$WA"
MOCK_NOW=1000000 ai || fail 'the future back-off run failed'
grep -q '^install-host --agent' "$MOCK_LOG" || fail 'a back-off stamped in the future held the install'
grep -q '"agent":"waiting"' "$TMP/out" && fail 'a back-off stamped in the future printed a wait'
pass 'a back-off stamped in the future counts as expired'

# 45. A renewal refused 403 or 404 (worker_tokens_off, forbidden, unknown_build) is said once per worker
#     until the answer changes (a marker under $SBX_SRV holding the answer, cleared by a renewal);
#     no answer is said every run, as before.
renew_setup
printf 403 >"$TMP/state/token-status"; echo '{"error":"worker_tokens_off"}' >"$TMP/state/token-answer"
OFF_LINE="token renewal for $WA refused: 403 worker_tokens_off; the old token stays"
MOCK_NOW=700 ai || fail 'the first worker_tokens_off renewal run failed'
[[ "$(grep -c "$OFF_LINE" "$TMP/out")" == 1 ]] || fail 'the first worker_tokens_off renewal is not said'
MOCK_NOW=715 ai || fail 'the second worker_tokens_off renewal run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] || fail 'the renewal was not retried'
grep -q "$OFF_LINE" "$TMP/out" && fail 'worker_tokens_off is said again with the same answer'
grep -q '"errors":0' "$TMP/out" || fail 'a repeated worker_tokens_off counted an error'
cmp -s "$TF" "$TMP/token.before" || fail 'a worker_tokens_off renewal changed the token'
echo '{"error":"forbidden"}' >"$TMP/state/token-answer"
MOCK_NOW=730 ai || fail 'the forbidden renewal run failed'
grep -q "token renewal for $WA refused: 403 forbidden" "$TMP/out" || fail 'another refusal is not said'
MOCK_NOW=745 ai || fail 'the second forbidden renewal run failed'
grep -q "token renewal for $WA refused: 403 forbidden" "$TMP/out" && fail 'a forbidden renewal is said again with the same answer'
grep -q '"errors":0' "$TMP/out" || fail 'a repeated forbidden renewal counted an error'
# A retired build still running: 404 unknown_build, said once too.
printf 404 >"$TMP/state/token-status"; echo '{"error":"unknown_build"}' >"$TMP/state/token-answer"
MOCK_NOW=746 ai || fail 'the unknown_build renewal run failed'
grep -q "token renewal for $WA refused: 404 unknown_build" "$TMP/out" || fail 'an unknown_build renewal is not said'
MOCK_NOW=747 ai || fail 'the second unknown_build renewal run failed'
grep -q "token renewal for $WA refused: 404 unknown_build" "$TMP/out" && fail 'an unknown_build renewal is said again with the same answer'
# No answer: said every run, and it clears the marker.
printf 000 >"$TMP/state/token-status"; rm -f "$TMP/state/token-answer"
MOCK_NOW=748 ai || fail 'the unanswered renewal run failed'
grep -q "token renewal for $WA refused: 000 no_answer" "$TMP/out" || fail 'an unanswered renewal is not said'
MOCK_NOW=749 ai || fail 'the second unanswered renewal run failed'
grep -q "token renewal for $WA refused: 000 no_answer" "$TMP/out" || fail 'an unanswered renewal is not said every run'
[[ ! -e "$TMP/srv/renew-refused/$WA" ]] || fail 'no answer left the renewal marker'
printf 403 >"$TMP/state/token-status"; echo '{"error":"worker_tokens_off"}' >"$TMP/state/token-answer"
MOCK_NOW=760 ai || fail 'the worker_tokens_off-again run failed'
grep -q "$OFF_LINE" "$TMP/out" || fail 'worker_tokens_off after another answer is not said again'
rm -f "$TMP/state/token-status" "$TMP/state/token-answer"
MOCK_NOW=775 ai || fail 'the renewal after worker_tokens_off failed'
grep -q "\"agent\":\"renewed\",\"worker\":\"$WA\"" "$TMP/out" || fail 'no renewal once tokens are issued again'
printf '0 1000\n' >"$TF.times"
printf 403 >"$TMP/state/token-status"; echo '{"error":"worker_tokens_off"}' >"$TMP/state/token-answer"
MOCK_NOW=790 ai || fail 'the worker_tokens_off-after-renewal run failed'
grep -q "$OFF_LINE" "$TMP/out" || fail 'a renewal did not clear the worker_tokens_off marker'
rm -f "$TMP/state/token-status" "$TMP/state/token-answer"
pass 'a renewal refused 403 or 404 is said once until the answer changes; no answer every run'

# 46. A 403 forbidden token answer (a digest-named build: its worker id is not named from its handle,
#     W.id) is refused not_agent_installable with the control plane's message, redacted and capped at
#     500 characters; no install, no install_failed; backed off 300 s like a failed install.
ai_setup false
printf 403 >"$TMP/state/token-status"
echo '{"error":"forbidden","message":"the worker is not named from its build'"'"'s handle (W.id)"}' >"$TMP/state/token-answer"
MOCK_NOW=2000000 ai || fail 'the forbidden install run failed'
grep -q '^install-host ' "$MOCK_LOG" && fail 'installed with a forbidden token'
[[ "$(reports)" == refused ]] || fail "a forbidden token reported more than a refusal: $(reports)"
jq -e --arg h "$HA" '.event == "refused" and .buildId == $h and .code == "not_agent_installable" and .reason == "the worker is not named from its build'"'"'s handle (W.id)"' "$W" >/dev/null ||
  fail "a forbidden token is not refused not_agent_installable with the message: $(cat "$W")"
[[ ! -e "$TF" ]] || fail 'a forbidden token wrote a token file'
[[ -f "$TMP/srv/install-failed/$WA" && "$(cut -f1 "$TMP/srv/install-failed/$WA")" == 2000000 ]] || fail 'a forbidden token wrote no back-off'
grep -q "\"agent\":\"refused\",\"worker\":\"$WA\",\"why\":\"worker token refused: the worker is not named" "$TMP/out" || fail 'the refusal is not said'
MOCK_NOW=2000299 ai || fail 'the +299 s run failed'
[[ ! -e "$TMP/state/token-requests" && -z "$(reports)" ]] || fail 'asked for a token again 299 s after a forbidden one'
grep -q "{\"agent\":\"waiting\",\"worker\":\"$WA\",\"why\":\"worker token refused 299 s ago; retried after 300 s\"}" "$TMP/out" || fail 'the back-off is not said'
MOCK_NOW=2000300 ai || fail 'the +300 s run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] || fail 'did not ask again 300 s after a forbidden token'
jq -e '.code == "not_agent_installable"' "$W" >/dev/null || fail 'the retry is not refused again'
# A long message with a host and an address in it: redacted, capped at 500.
long="$(printf 'x%.0s' {1..600})"
echo "{\"error\":\"forbidden\",\"message\":\"held by relay.internal.example.com at 10.1.2.3 $long\"}" >"$TMP/state/token-answer"
rm -rf "$TMP/srv/install-failed"
MOCK_NOW=2001000 ai || fail 'the long-message run failed'
jq -e '(.reason | length) == 500 and (.reason | startswith("held by <host> at <ip> x"))' "$W" >/dev/null || fail "the message is not redacted and capped: $(cat "$W")"
# With no message: a fixed reason.
echo '{"error":"forbidden"}' >"$TMP/state/token-answer"
rm -rf "$TMP/srv/install-failed"
MOCK_NOW=2002000 ai || fail 'the no-message run failed'
jq -e '.code == "not_agent_installable" and .reason == "the control plane issues no worker token for this worker"' "$W" >/dev/null || fail "no message: $(cat "$W")"
rm -f "$TMP/state/token-status" "$TMP/state/token-answer"
pass 'a forbidden token is refused not_agent_installable with its message, backed off 300 s'

# 47. A build whose memory file does not match is refused memfile_mismatch before an install: no token
#     request, no install-host.sh.
ai_setup false
snapfiles "$TMP/srv/snapshots/tpl-a-0123456789ab" 4096 1048576
ai || fail 'the mismatched install run failed'
[[ ! -e "$TMP/state/token-requests" ]] && ! grep -q '^install-host ' "$MOCK_LOG" || fail 'tried to install a build whose memory file does not match'
[[ "$(reports)" == refused ]] || fail "a mismatched build's reports: $(reports)"
jq -e --arg h "$HA" '.event == "refused" and .buildId == $h and .code == "memfile_mismatch"' "$W" >/dev/null || fail "not refused memfile_mismatch: $(cat "$W")"
[[ ! -e "$TMP/srv/install-failed/$WA" ]] || fail 'a memfile mismatch wrote an install back-off'
pass 'a memfile mismatch is refused before an install'

# 48. The removal of a build whose agent install left a token file and no env file (a refusal before
#     install-host.sh's trap) drops the token file too.
ai_setup false
(umask 077 && printf 'left.token.x' >"$TF" && printf '0 1000\n' >"$TF.times")
jq -n --arg h "$HA" --arg w "$WA" '{run: [], stop: [], remove: [{template: "tpl-a", buildId: $h, worker: $w}]}' >"$TMP/state/wanted-answer"
ai || fail 'the leftover-token removal run failed'
grep -q "\"agent\":\"removed\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the build was not removed'
[[ ! -e "$TF" && ! -e "$TF.times" ]] || fail 'the removal left the token file'
pass 'the removal drops a leftover token file'

# 49. A worker report's reason leaves the host redacted, as a failed build's does (every event): the
#     control plane keeps it, readable by clients and append-only in provenance. The agent's own
#     functions, run alone, with the API call stubbed to keep what it would send.
(
  WORK="$TMP/wr" SBX_HOST_ID=host-1; export SBX_REGISTRY=reg.internal
  mkdir -p "$WORK"
  api() { cp "$3" "$WORK/sent.json"; }
  error() { echo "error: $*" >&2; }
  eval "$(sed -n -e '/^redact() {/,/^}/p' -e '/^worker_report() {/,/^}/p' "$A")"
  declare -F redact worker_report >/dev/null || fail 'redact or worker_report not found in the agent'
  worker_report sha256:3 refused 'pull https://quay.io/acme/moca-microvm failed; reg.internal/x unreachable at 10.0.0.7' start_failed
  ! grep -qE 'quay\.io|reg\.internal|10\.0\.0\.7|https?://' "$WORK/sent.json" || fail "a worker report's reason left the host unredacted: $(cat "$WORK/sent.json")"
  jq -e '.event == "refused" and .code == "start_failed" and (.reason | test("<url>")) and (.reason | test("<registry>")) and (.reason | test("<ip>"))' \
    "$WORK/sent.json" >/dev/null || fail "the redacted reason is not marked: $(cat "$WORK/sent.json")"
  worker_report sha256:3 detached 'stopped for reg.internal'
  jq -e '.event == "detached" and .reason == "stopped for <registry>"' "$WORK/sent.json" >/dev/null || fail "a non-refusal's reason is not redacted: $(cat "$WORK/sent.json")"
  worker_report sha256:3 attached
  jq -e '. == {buildId: "sha256:3", event: "attached"}' "$WORK/sent.json" >/dev/null || fail "a report with no reason gained one: $(cat "$WORK/sent.json")"
) || exit 1
pass "a worker report's reason is redacted (registry, URL, IP) for every event; none is added when there is none"

# 50-54. Preemption (self-serve templates §7.3): for each wanted answer's `preempt` entry whose unit is
#     active, the agent asks the worker to drain over its control socket (step 2's exact curl line) and
#     stops it only once it drained, reported `detached` (reason preempted); anything else is
#     `preempt_refused`, code busy, nothing stopped. The inventory says it handles `preempt`.
HB="sha256:$(printf 'b%.0s' {1..64})" WB=sbx_tpl_b_0123456789ab SYS_FOR="sha256:$(printf 'c%.0s' {1..64})"
DRAIN_LINE="curl -fsS --max-time 5 --unix-socket /run/sbx/workers/$WA/control.sock -X POST http://localhost/drain-if-idle"
pe_setup() { # pe_setup: WA installed and running, in run and in preempt (for SYS_FOR)
  ai_setup false
  ai || fail 'the install before preemption failed'
  rm -f "$TMP/state/drain-"* "$TMP/state/fail-stop-"*
  jq -n --arg h "$HA" --arg w "$WA" --arg f "$SYS_FOR" \
    '{run: [{template: "tpl-a", buildId: $h, worker: $w}], stop: [], starting: [], preempt: [{template: "tpl-a", buildId: $h, worker: $w, for: $f}]}' \
    >"$TMP/state/wanted-answer"
}
reports_full() { jq -cs --arg h "${1:-$HA}" 'map(select(.buildId == $h))' "$TMP/state/worker-reports"; }
no_preempt() { jq 'del(.preempt)' "$TMP/state/wanted-answer" >"$TMP/wa.tmp" && mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"; }

# 50. stops a preempt worker the worker reports drained, and reports detached preempted
pe_setup
printf '{"drained":true}' >"$TMP/state/drain-$WA"
ai || fail 'the preemption run failed'
jq -e '.limits.preempt == true' "$INV" >/dev/null || fail "the inventory does not say preempt true: $(jq -c .limits "$INV")"
grep -qxF -- "$DRAIN_LINE" "$MOCK_LOG" || fail "drain-if-idle was not called as step 2 says: $(grep -- '--unix-socket' "$MOCK_LOG")"
grep -q "systemctl stop sbx-worker@$WA.service" "$MOCK_LOG" || fail 'the drained worker was not stopped'
[[ ! -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'the drained worker still runs'
[[ "$(reports_full)" == "[{\"buildId\":\"$HA\",\"event\":\"detached\",\"reason\":\"preempted\"}]" ]] || fail "the reports: $(reports_full)"
grep -q "\"agent\":\"preempted\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the preemption is not said'
grep -q '"stopped":1,.*"errors":0,"installed":0,"preempted":1' "$TMP/out" || fail 'the preemption is not counted'
# An older control plane's answer (no preempt): nothing asked.
pe_setup
no_preempt
rm -f "$TMP/state/drain-calls"
ai || fail 'the no-preempt run failed'
[[ ! -e "$TMP/state/drain-calls" ]] || fail 'a wanted answer with no preempt asked a worker to drain'
grep -q '"preempted":0' "$TMP/out" || fail 'no preemption is not counted 0'
pass 'stops a preempt worker the worker reports drained, and reports detached preempted'

# 51. leaves one that isn't drained, and one with no control socket, reporting preempt_refused busy (§10)
pe_setup
touch "$TMP/state/active-sbx-worker@$WB.service"
printf '{"drained":false,"inFlight":1,"leaseVMs":0}' >"$TMP/state/drain-$WA" # WB: no drain file, no socket
jq --arg h "$HB" --arg w "$WB" --arg f "$SYS_FOR" '.preempt += [{template: "tpl-b", buildId: $h, worker: $w, for: $f}]' \
  "$TMP/state/wanted-answer" >"$TMP/wa.tmp" && mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
rm -f "$TMP/state/drain-calls"
ai || fail 'the busy preemption run failed'
[[ "$(tr '\n' ' ' <"$TMP/state/drain-calls")" == "$WA $WB " ]] || fail "drain-if-idle calls: $(cat "$TMP/state/drain-calls")"
grep -q 'systemctl stop' "$MOCK_LOG" && fail 'stopped a worker that did not drain'
[[ -f "$TMP/state/active-sbx-worker@$WA.service" && -f "$TMP/state/active-sbx-worker@$WB.service" ]] || fail 'a busy worker no longer runs'
for hb in "$HA" "$HB"; do
  [[ "$(reports_full "$hb")" == "[{\"buildId\":\"$hb\",\"event\":\"preempt_refused\",\"reason\":\"busy\",\"code\":\"busy\"}]" ]] ||
    fail "the busy reports for $hb: $(reports_full "$hb")"
done
[[ "$(grep -c '"agent":"preempt_refused"' "$TMP/out")" == 2 ]] || fail 'the refusals are not said'
grep -q '"errors":0,"installed":0,"preempted":0' "$TMP/out" || fail 'a busy worker is counted as preempted, or as an error'
rm -f "$TMP/state/active-sbx-worker@$WB.service"
pass "leaves one that isn't drained, and one with no control socket, reporting preempt_refused busy"

# 52. a failed stop after a drain reports preempt_refused (Review Focus 1: its drain undoes itself)
pe_setup
printf '{"drained":true}' >"$TMP/state/drain-$WA"
touch "$TMP/state/fail-stop-sbx-worker@$WA.service"
ai || fail 'the failed-stop preemption run failed'
grep -q "systemctl stop sbx-worker@$WA.service" "$MOCK_LOG" || fail 'the stop was not tried'
[[ "$(reports_full)" == "[{\"buildId\":\"$HA\",\"event\":\"preempt_refused\",\"code\":\"busy\"}]" ]] || fail "the failed-stop reports: $(reports_full)"
grep -q "\"agent\":\"error\",\"why\":\"stop sbx-worker@$WA.service failed after it drained" "$TMP/out" || fail 'the failed stop is not an error line'
grep -q '"preempted":0' "$TMP/out" || fail 'a failed stop is counted as preempted'
rm -f "$TMP/state/fail-stop-"*
pass 'a failed stop after a drain reports preempt_refused'

# 53. does not start, in the same run, a worker it stopped for preemption (decision 7: the answer it
#     applies still lists it in run); the next answer that runs it and asks nothing starts it.
pe_setup
printf '{"drained":true}' >"$TMP/state/drain-$WA"
ai || fail 'the preempt-then-start run failed'
grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" && fail 'started, in the same run, the worker it stopped for preemption'
grep -q '^install-host ' "$MOCK_LOG" && fail 'reinstalled the worker it stopped for preemption'
[[ ! -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'the preempted worker runs'
no_preempt
ai || fail 'the run after the preemption failed'
grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" || fail 'the next run did not start the worker'
pass 'does not start, in the same run, a worker it stopped for preemption'

# 54. reinstalls an idle agent-installed worker whose worker-defaults.env changed; leaves a busy one
#     (decision 8: the manifest's agent-installed sha256 is not the bundle's now). Running: asked to
#     drain; drained, stopped, reinstalled with --force (which starts it), counted as a start; busy,
#     left.
sha_of_defaults() { { sha256sum 2>/dev/null || shasum -a 256; } <"$TMP/host-agent/worker-defaults.env" | cut -d' ' -f1; }
renew_setup
rm -f "$TMP/state/drain-"*
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
printf '{"drained":false,"inFlight":0,"leaseVMs":1}' >"$TMP/state/drain-$WA"
MOCK_NOW=100 ai || fail 'the busy stale-defaults run failed'
grep -qxF -- "$DRAIN_LINE" "$MOCK_LOG" || fail 'a stale running worker was not asked to drain'
grep -q '^install-host ' "$MOCK_LOG" && fail 'reinstalled a busy worker'
grep -q 'systemctl stop' "$MOCK_LOG" && fail 'stopped a busy worker'
grep -q "\"agent\":\"waiting\",\"worker\":\"$WA\",\"why\":\"worker-defaults.env changed: reinstalled once idle\"" "$TMP/out" || fail 'the busy stale worker is not said'
[[ -z "$(reports)" ]] || fail "a busy stale worker reported: $(reports)"
# Idle now: drained, stopped, reinstalled with --force, started (the install restarts it), the manifest's sha the bundle's.
printf '{"drained":true}' >"$TMP/state/drain-$WA"
MOCK_NOW=100 ai || fail 'the idle stale-defaults run failed'
[[ "$(grep -E '^(systemctl (stop|start) sbx-worker|install-host )' "$MOCK_LOG")" == "systemctl stop sbx-worker@$WA.service"$'\n'"$INSTALL_ARGV --no-egress --force" ]] ||
  fail "the reinstall's steps: $(grep -E '^(systemctl (stop|start) sbx-worker|install-host )' "$MOCK_LOG")"
[[ -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'the reinstalled worker does not run'
grep -qx "agent-installed $WA $(sha_of_defaults)" "$TMP/manifest" || fail "the manifest's sha is not the bundle's: $(cat "$TMP/manifest")"
[[ "$(reports)" == attached ]] || fail "the reinstall's reports: $(reports)"
grep -q "\"agent\":\"reinstalled\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the reinstall is not said'
grep -q '"started":1,' "$TMP/out" || fail 'the reinstall is not counted as a start'
MOCK_NOW=100 ai || fail 'the run after the reinstall failed'
grep -q -e '^install-host ' -e 'unix-socket' "$MOCK_LOG" && fail 'reinstalled (or asked) again with the current defaults'
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
pass 'reinstalls an idle agent-installed worker whose worker-defaults.env changed; leaves a busy one'

# 55. a failed reinstall never leaves a worker half-removed and silent: install-host.sh rolls it back to
#     nothing, so it is install_failed (the redacted reason, the 300 s back-off), `detached` for the stop
#     it made, and its start slot is given back (with SBX_START_CONCURRENCY=1, the next stale worker
#     still gets it). Within the back-off the worker is neither reinstalled nor installed.
HC="sha256:$(printf 'd%.0s' {1..64})" WC=sbx_tpl_c_0123456789ab
renew_setup
snapfiles "$TMP/srv/snapshots/tpl-c-0123456789ab" 4096
jq -n --arg h "$HC" --arg w "$WC" '{schema: "moca-sbx-template/1", id: "tpl-c", worker: $w, snapshot: "tpl-c-0123456789ab", manifest_hash: $h, egress: false}' \
  >"$TMP/srv/templates/tpl-c-0123456789ab.json"
jq -n --arg a "$HA" --arg wa "$WA" --arg c "$HC" --arg wc "$WC" \
  '{run: [{template: "tpl-a", buildId: $a, worker: $wa}, {template: "tpl-c", buildId: $c, worker: $wc}], stop: [], starting: []}' >"$TMP/state/wanted-answer"
MOCK_NOW=100 ai || fail 'the install of the second worker failed'
[[ -f "$TMP/state/active-sbx-worker@$WC.service" ]] || fail 'the second worker was not installed'
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
printf '{"drained":true}' >"$TMP/state/drain-$WA"; printf '{"drained":true}' >"$TMP/state/drain-$WC"
printf 'the relay at 10.0.0.9 refused the token' >"$TMP/state/install-fail-$WA"
SBX_START_CONCURRENCY=1 MOCK_NOW=200 ai || fail 'the failed-reinstall run failed'
[[ "$(reports)" == 'detached install_failed' ]] || fail "the failed reinstall's reports: $(reports)"
jq -se --arg h "$HA" 'map(select(.buildId == $h and .event == "install_failed")) | length == 1 and (.[0].reason | test("^reinstall for changed worker-defaults.env: .*install-host.sh: the relay at <ip> refused the token$"))' \
  "$TMP/state/worker-reports" >/dev/null || fail "the install_failed reason: $(reports_full)"
[[ "$(cut -f1 "$TMP/srv/install-failed/$WA" 2>/dev/null)" == 200 ]] || fail 'no install back-off for the failed reinstall'
grep -q "\"agent\":\"error\",\"why\":\"install of $WA failed" "$TMP/out" || fail 'the failed reinstall is not an error line'
[[ "$(reports "$HC")" == attached && "$(grep -c '^install-host ' "$MOCK_LOG")" == 2 ]] || fail "the slot was not given back: $(reports "$HC")"
[[ -f "$TMP/state/active-sbx-worker@$WC.service" ]] || fail 'the second stale worker does not run'
rm -f "$TMP/state/install-fail-$WA"
SBX_START_CONCURRENCY=1 MOCK_NOW=300 ai || fail 'the run in the back-off failed'
grep -q '^install-host ' "$MOCK_LOG" && fail 'reinstalled or installed within the back-off'
grep -q "\"agent\":\"waiting\",\"worker\":\"$WA\",\"why\":\"install failed 100 s ago" "$TMP/out" || fail 'the back-off is not said'
rm -rf "$TMP/srv/snapshots/tpl-c-0123456789ab" "$TMP/srv/templates/tpl-c-0123456789ab.json" "$TMP/workers/$WC".* "$TMP/state/active-sbx-worker@$WC.service"
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
pass 'a failed reinstall reports install_failed and detached, backs off, and gives its start slot back'

# 56. with SBX_AGENT_INSTALL=0 nothing is reinstalled: a running stale worker is not asked to drain, and a
#     stopped wanted one is started as an operator's would be.
renew_setup
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
printf '{"drained":true}' >"$TMP/state/drain-$WA"; rm -f "$TMP/state/drain-calls"
: >"$TMP/state/worker-reports"
SBX_AGENT_INSTALL=0 MOCK_NOW=100 wo || fail 'the SBX_AGENT_INSTALL=0 stale run failed'
[[ ! -e "$TMP/state/drain-calls" ]] && ! grep -q '^install-host ' "$MOCK_LOG" || fail 'SBX_AGENT_INSTALL=0 reinstalled (or asked to drain)'
[[ -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'SBX_AGENT_INSTALL=0 stopped the stale worker'
rm -f "$TMP/state/active-sbx-worker@$WA.service"
SBX_AGENT_INSTALL=0 MOCK_NOW=100 wo || fail 'the SBX_AGENT_INSTALL=0 stopped stale run failed'
grep -q '^install-host ' "$MOCK_LOG" && fail 'SBX_AGENT_INSTALL=0 reinstalled a stopped worker'
grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" || fail 'SBX_AGENT_INSTALL=0 did not start the wanted worker'
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
pass 'with SBX_AGENT_INSTALL=0 nothing is reinstalled'

# 57. a stopped stale worker is reinstalled only when it is wanted, and that reinstall is its start (the
#     start loop leaves it, `attached`, the start book, counted); one not wanted is left alone.
renew_setup
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
rm -f "$TMP/state/active-sbx-worker@$WA.service" "$TMP/state/drain-calls" "$TMP/srv/start-times"
MOCK_NOW=100 ai || fail 'the wanted stopped stale run failed'
grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" && fail 'started a stale worker with the old defaults'
[[ ! -e "$TMP/state/drain-calls" ]] || fail 'asked a stopped worker to drain'
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV --no-egress --force" ]] || fail "the wanted stopped worker's reinstall: $(grep '^install-host ' "$MOCK_LOG")"
[[ -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'the reinstalled wanted worker does not run'
grep -qx "agent-installed $WA $(sha_of_defaults)" "$TMP/manifest" || fail 'the wanted stopped worker was not reinstalled with the current defaults'
[[ "$(reports)" == attached ]] || fail "the wanted stopped worker's reports: $(reports)"
grep -q '"started":1,' "$TMP/out" || fail 'the reinstall is not counted as a start'
grep -q "^$WA"$'\t'"$HA"$'\t'100 "$TMP/srv/start-times" || fail 'the reinstall is not in the start book'
renew_setup
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
rm -f "$TMP/state/active-sbx-worker@$WA.service"
jq -n '{run: [], stop: [], starting: []}' >"$TMP/state/wanted-answer"
MOCK_NOW=100 ai || fail 'the unwanted stopped stale run failed'
grep -q -e '^install-host ' -e 'systemctl start' "$MOCK_LOG" && fail 'reinstalled or started a stale worker that is not wanted'
[[ ! -f "$TMP/state/active-sbx-worker@$WA.service" && -z "$(reports)" ]] || fail 'an unwanted stale worker was touched'
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
pass 'a stopped stale worker is reinstalled, as its start, only when wanted; one not wanted is left alone'

# 58. a running stale worker with no start slot free is said waiting and left alone (not asked to
#     drain); a worker preempted in this run is not reinstalled though its defaults changed.
renew_setup
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
printf '{"drained":true}' >"$TMP/state/drain-$WA"; rm -f "$TMP/state/drain-calls"
jq -n --arg h "$HA" --arg w "$WA" '{run: [{template: "tpl-a", buildId: $h, worker: $w}], stop: [], starting: [$h]}' >"$TMP/state/wanted-answer"
SBX_START_CONCURRENCY=1 MOCK_NOW=100 ai || fail 'the no-slot stale run failed'
grep -q "\"agent\":\"waiting\",\"worker\":\"$WA\",\"why\":\"worker-defaults.env changed: reinstalled when a start slot is free\"" "$TMP/out" || fail 'the no-slot wait is not said'
[[ ! -e "$TMP/state/drain-calls" ]] || fail 'asked a worker to drain with no start slot free'
grep -q -e '^install-host ' -e 'systemctl stop' "$MOCK_LOG" && fail 'stopped or reinstalled a worker with no start slot free'
pe_setup
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
printf '{"drained":true}' >"$TMP/state/drain-$WA"
ai || fail 'the preempted stale run failed'
grep -q "\"agent\":\"preempted\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the stale worker was not preempted'
grep -q '^install-host ' "$MOCK_LOG" && fail 'reinstalled a worker preempted in the same run'
grep -qx "agent-installed $WA $(sha_of_defaults)" "$TMP/manifest" && fail 'the preempted worker has the current defaults'
[[ ! -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'the preempted stale worker runs'
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
pass 'a running stale worker with no start slot waits; a worker preempted this run is not reinstalled'

# 59. a wanted stale worker the agent cannot reinstall (here: no token file) still starts, with the old
#     defaults, as the start loop would start it (attached, counted, the start book), and an error line
#     says why it was not reinstalled; it never stays stopped for it.
renew_setup
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
rm -f "$TMP/state/active-sbx-worker@$WA.service" "$TF" "$TMP/srv/start-times"
MOCK_NOW=100 ai || fail 'the no-token stale run failed'
grep -q '^install-host ' "$MOCK_LOG" && fail 'reinstalled a worker with no token file'
grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" || fail 'a wanted stale worker it cannot reinstall was not started'
[[ -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'the wanted stale worker does not run'
[[ "$(reports)" == attached ]] || fail "the plain start's reports: $(reports)"
grep -q '"started":1,' "$TMP/out" || fail 'the plain start is not counted'
grep -q "^$WA"$'\t'"$HA"$'\t'100 "$TMP/srv/start-times" || fail 'the plain start is not in the start book'
grep -q "\"agent\":\"error\",\"why\":\"worker $WA: worker-defaults.env changed, but it has no token file to reinstall it with; started with the old defaults\"" "$TMP/out" ||
  fail 'no line says why it was not reinstalled'
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
pass "a wanted stale worker the agent can't reinstall still starts, and the reason is said"

# 60. The host's own bounds on agent installs: SBX_AGENT_INSTALL_ONLY (unset: any; empty: none),
#     SBX_AGENT_EGRESS (default 1) and SBX_AGENT_MAX_GUEST_MB. Each refusal is reported
#     not_agent_installable with the setting named, before any start slot or token is asked for.
guard_refused() { # guard_refused WHAT PATTERN: refused, nothing asked for, nothing installed
  jq -e --arg h "$HA" --arg p "$2" '.event == "refused" and .buildId == $h and .code == "not_agent_installable" and (.reason | test($p))' "$W" >/dev/null ||
    fail "$1: not refused not_agent_installable /$2/: $(cat "$W" 2>/dev/null)"
  [[ ! -e "$TMP/state/token-requests" ]] || fail "$1: asked for a worker token"
  ! grep -q '^install-host ' "$MOCK_LOG" || fail "$1: ran install-host.sh"
  [[ ! -e "$TF" && ! -e "$TMP/srv/install-failed/$WA" ]] || fail "$1: wrote a token or a back-off"
  grep -q '"errors":0' "$TMP/out" || fail "$1: counted an error"
}
# A malformed SBX_AGENT_INSTALL_ONLY, a bad SBX_AGENT_EGRESS or SBX_AGENT_MAX_GUEST_MB: refused at
# start (rc 2), before any call.
for bad in "SBX_AGENT_INSTALL=1 SBX_AGENT_INSTALL_ONLY=Bad_Id" "SBX_AGENT_INSTALL=1 SBX_AGENT_INSTALL_ONLY=tpl-a,*" \
  'SBX_AGENT_EGRESS=2' 'SBX_AGENT_EGRESS=yes' 'SBX_AGENT_MAX_GUEST_MB=64' 'SBX_AGENT_MAX_GUEST_MB=02048' 'SBX_AGENT_MAX_GUEST_MB=2g'; do
  : >"$MOCK_LOG"
  # shellcheck disable=SC2086 # word-split on purpose: one or two assignments
  rc=0; env -u SBX_AGENT_INSTALL_ONLY $bad bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted $bad (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing $bad"
done
# A `*` among ids is refused, whatever the cwd holds (it must not glob into names like template ids).
mkdir -p "$TMP/globdir/etc" "$TMP/globdir/srv"
for v in 'tpl-a *' '* tpl-a' 'tpl-a, *'; do
  rc=0; (cd "$TMP/globdir" && env SBX_AGENT_INSTALL=1 SBX_AGENT_INSTALL_ONLY="$v" bash "$A" --wanted-only) >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted SBX_AGENT_INSTALL_ONLY='$v' in a directory with entries (rc $rc)"
  grep -q "SBX_AGENT_INSTALL_ONLY: '\*' is not a template id" "$TMP/out" || fail "the '$v' refusal does not name '*': $(tail -1 "$TMP/out")"
done
# `*` alone: any.
ai_setup false
SBX_AGENT_INSTALL_ONLY='*' SBX_AGENT_EGRESS=0 ai || fail "the SBX_AGENT_INSTALL_ONLY='*' run failed"
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV --no-egress" ]] || fail "SBX_AGENT_INSTALL_ONLY='*' did not install tpl-a"
# Unset: any template, as before.
ai_setup false
(unset SBX_AGENT_INSTALL_ONLY; rm -f "$TMP/state/token-requests" "$TMP/state/worker-reports"; : >"$TMP/state/worker-reports"
  SBX_AGENT_INSTALL=1 SBX_AGENT_EGRESS=0 wo) || fail 'the unset SBX_AGENT_INSTALL_ONLY run failed'
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV --no-egress" ]] || fail 'SBX_AGENT_INSTALL_ONLY unset did not install tpl-a'
# Not in the list (empty names none): refused; listed (comma or space separated): installed.
for only in '' 'tpl-b' 'tpl-b tpl-c'; do
  ai_setup false
  SBX_AGENT_INSTALL_ONLY="$only" ai || fail "the SBX_AGENT_INSTALL_ONLY='$only' run failed"
  guard_refused "SBX_AGENT_INSTALL_ONLY='$only'" '^template tpl-a is not in SBX_AGENT_INSTALL_ONLY on this host$'
done
for only in 'tpl-a' 'tpl-b,tpl-a' 'tpl-b tpl-a'; do
  ai_setup false
  SBX_AGENT_INSTALL_ONLY="$only" ai || fail "the SBX_AGENT_INSTALL_ONLY='$only' run failed"
  [[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV --no-egress" ]] || fail "SBX_AGENT_INSTALL_ONLY='$only' did not install tpl-a"
done
# An egress record: SBX_AGENT_EGRESS=0 refuses it; unset, empty or 1 installs it without --no-egress
# (the default is 1, as before). A record with no egress field asks for egress (install-host.sh's
# reading), so it is refused under 0 too.
ai_setup true
SBX_AGENT_INSTALL_ONLY=tpl-a SBX_AGENT_EGRESS=0 ai || fail 'the SBX_AGENT_EGRESS=0 run failed'
guard_refused 'SBX_AGENT_EGRESS=0' '^template tpl-a asks for egress and this host installs none \(SBX_AGENT_EGRESS=0\)$'
for e in unset ''; do
  ai_setup true
  (rm -f "$TMP/state/token-requests" "$TMP/state/worker-reports"; : >"$TMP/state/worker-reports"
    if [[ "$e" == unset ]]; then unset SBX_AGENT_EGRESS; else export SBX_AGENT_EGRESS=''; fi
    SBX_AGENT_INSTALL=1 SBX_AGENT_INSTALL_ONLY=tpl-a wo) || fail "the SBX_AGENT_EGRESS $e run failed"
  [[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV" ]] || fail "SBX_AGENT_EGRESS $e (the default, 1) did not install the egress record"
done
ai_setup false
jq 'del(.egress)' "$TMP/srv/templates/tpl-a-0123456789ab.json" >"$TMP/rec" && mv "$TMP/rec" "$TMP/srv/templates/tpl-a-0123456789ab.json"
SBX_AGENT_INSTALL_ONLY=tpl-a SBX_AGENT_EGRESS=0 ai || fail 'the no-egress-field run failed'
guard_refused 'a record with no egress field' 'asks for egress'
ai_setup true
SBX_AGENT_INSTALL_ONLY=tpl-a SBX_AGENT_EGRESS=1 ai || fail 'the SBX_AGENT_EGRESS=1 run failed'
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV" ]] || fail 'SBX_AGENT_EGRESS=1 did not install the egress record'
# SBX_AGENT_MAX_GUEST_MB: a record over it, or with no guest_ram_mb, is refused; at it, installed.
gr() { jq --argjson g "$1" '.guest_ram_mb = $g' "$TMP/srv/templates/tpl-a-0123456789ab.json" >"$TMP/rec" && mv "$TMP/rec" "$TMP/srv/templates/tpl-a-0123456789ab.json"; }
ai_setup false; gr 4096
SBX_AGENT_INSTALL_ONLY=tpl-a SBX_AGENT_MAX_GUEST_MB=2048 ai || fail 'the over-cap run failed'
guard_refused 'guest_ram_mb 4096 over 2048' '^template tpl-a guest_ram_mb 4096 is over SBX_AGENT_MAX_GUEST_MB 2048 on this host$'
ai_setup false
SBX_AGENT_INSTALL_ONLY=tpl-a SBX_AGENT_MAX_GUEST_MB=2048 ai || fail 'the no-guest run failed'
guard_refused 'no guest_ram_mb' 'guest_ram_mb unknown is over'
ai_setup false; gr 2048
SBX_AGENT_INSTALL_ONLY=tpl-a SBX_AGENT_MAX_GUEST_MB=2048 ai || fail 'the at-cap run failed'
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV --no-egress" ]] || fail 'guest_ram_mb 2048 at the cap was not installed'
# A stale agent worker (worker-defaults.env changed) the bounds now refuse is neither drained, nor
# reinstalled, nor started by the reinstall path, running or stopped; an error line says why.
for state in running stopped; do
  renew_setup
  printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
  rm -f "$TMP/state/drain-calls"
  [[ "$state" == running ]] || rm -f "$TMP/state/active-sbx-worker@$WA.service"
  SBX_AGENT_INSTALL_ONLY=tpl-b MOCK_NOW=100 ai || fail "the bounded stale ($state) run failed"
  ! grep -q -e '^install-host ' -e "systemctl start sbx-worker@$WA" "$MOCK_LOG" || fail "reinstalled or started a $state stale worker the bounds refuse"
  [[ ! -e "$TMP/state/drain-calls" ]] || fail "asked a $state stale worker the bounds refuse to drain"
  grep -q "worker $WA: worker-defaults.env changed, but template tpl-a is not in SBX_AGENT_INSTALL_ONLY on this host; not reinstalled" "$TMP/out" ||
    fail "no line says why the $state stale worker was not reinstalled"
done
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
pass "the host's bounds: SBX_AGENT_INSTALL_ONLY (unset any, empty none), SBX_AGENT_EGRESS (0 refuses, default 1) and SBX_AGENT_MAX_GUEST_MB refuse an install not_agent_installable before any token; bad values refused at start; a stale worker they refuse is not reinstalled"

# 61. SBX_AGENT_PREEMPT (#1211): unset, empty or 1 takes part in preemption (limits.preempt true, as
#     in 50); 0 opts the host out: limits.preempt false, and a `preempt` entry sent anyway is refused
#     `preempt_refused` (code busy, the reason naming the setting) with no drain-if-idle and no stop,
#     whatever the worker would answer; another value is refused at start, before any call.
for v in 1 ''; do
  pe_setup
  printf '{"drained":true}' >"$TMP/state/drain-$WA"
  SBX_AGENT_PREEMPT="$v" ai || fail "the SBX_AGENT_PREEMPT='$v' run failed"
  jq -e '.limits.preempt == true' "$INV" >/dev/null || fail "SBX_AGENT_PREEMPT='$v': limits.preempt is not true: $(jq -c .limits "$INV")"
  grep -q '"preempted":1' "$TMP/out" || fail "SBX_AGENT_PREEMPT='$v' did not preempt"
done
pe_setup
printf '{"drained":true}' >"$TMP/state/drain-$WA"
touch "$TMP/state/active-sbx-worker@$WB.service"
jq --arg h "$HB" --arg w "$WB" --arg f "$SYS_FOR" '.preempt += [{template: "tpl-b", buildId: $h, worker: $w, for: $f}]' \
  "$TMP/state/wanted-answer" >"$TMP/wa.tmp" && mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
rm -f "$TMP/state/drain-calls"
SBX_AGENT_PREEMPT=0 ai || fail 'the SBX_AGENT_PREEMPT=0 run failed'
jq -e '.limits.preempt == false' "$INV" >/dev/null || fail "SBX_AGENT_PREEMPT=0: limits.preempt is not false: $(jq -c .limits "$INV")"
[[ ! -e "$TMP/state/drain-calls" ]] || fail "SBX_AGENT_PREEMPT=0 asked a worker to drain: $(cat "$TMP/state/drain-calls")"
grep -q 'systemctl stop' "$MOCK_LOG" && fail 'SBX_AGENT_PREEMPT=0 stopped a worker'
[[ -f "$TMP/state/active-sbx-worker@$WA.service" && -f "$TMP/state/active-sbx-worker@$WB.service" ]] || fail 'SBX_AGENT_PREEMPT=0: a worker no longer runs'
for hb in "$HA" "$HB"; do
  [[ "$(reports_full "$hb")" == "[{\"buildId\":\"$hb\",\"event\":\"preempt_refused\",\"reason\":\"preemption is off on this host (SBX_AGENT_PREEMPT=0)\",\"code\":\"busy\"}]" ]] ||
    fail "SBX_AGENT_PREEMPT=0: the reports for $hb: $(reports_full "$hb")"
done
[[ "$(grep -c '"agent":"preempt_refused","worker":"[^"]*","why":"SBX_AGENT_PREEMPT=0"' "$TMP/out")" == 2 ]] || fail 'SBX_AGENT_PREEMPT=0: the refusals are not said'
grep -q '"stopped":0,.*"errors":0,"installed":0,"preempted":0' "$TMP/out" || fail 'SBX_AGENT_PREEMPT=0: a refusal is counted as a stop, a preemption or an error'
rm -f "$TMP/state/active-sbx-worker@$WB.service"
for bad in 2 yes true ' 0'; do
  : >"$MOCK_LOG"
  rc=0; SBX_AGENT_PREEMPT="$bad" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted SBX_AGENT_PREEMPT='$bad' (rc $rc)"
  grep -q 'SBX_AGENT_PREEMPT must be 0' "$TMP/out" || fail "the SBX_AGENT_PREEMPT='$bad' refusal does not name the setting"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing SBX_AGENT_PREEMPT='$bad'"
done
pass 'SBX_AGENT_PREEMPT: unset, empty or 1 reports preempt true and preempts; 0 reports preempt false and refuses every preempt entry, draining and stopping nothing; other values refused at start'

# 62. Token renewal and the install switches (#1212): renewal is not an install, so SBX_AGENT_INSTALL=0
#     and the install bounds leave it on: a running agent-installed worker keeps its token renewed.
#     SBX_AGENT_RENEW=0 renews nothing (the token and its times stay, nothing said or reported, the
#     worker left running); unset, empty or 1 renews; another value is refused at start, before any call.
renew_setup
rm -f "$TMP/state/token-requests"
SBX_AGENT_INSTALL=0 SBX_AGENT_INSTALL_ONLY=tpl-b SBX_AGENT_EGRESS=0 SBX_AGENT_MAX_GUEST_MB=128 MOCK_NOW=500 wo ||
  fail 'the installs-off renewal run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" && "$(cat "$TF.times")" == '500 1500' ]] ||
  fail 'SBX_AGENT_INSTALL=0 with tightened bounds did not renew the running agent-installed worker'
grep -q "\"agent\":\"renewed\",\"worker\":\"$WA\"" "$TMP/out" || fail 'the installs-off renewal is not said'
for v in 1 ''; do
  renew_setup
  SBX_AGENT_RENEW="$v" MOCK_NOW=500 ai || fail "the SBX_AGENT_RENEW='$v' run failed"
  [[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] || fail "SBX_AGENT_RENEW='$v' did not renew"
done
renew_setup
SBX_AGENT_RENEW=0 MOCK_NOW=900 ai || fail 'the SBX_AGENT_RENEW=0 run failed'
[[ ! -e "$TMP/state/token-requests" ]] || fail 'SBX_AGENT_RENEW=0 requested a worker token'
cmp -s "$TF" "$TMP/token.before" && [[ "$(cat "$TF.times")" == '0 1000' ]] || fail 'SBX_AGENT_RENEW=0 changed the token or its times'
grep -q '"agent":"renewed"' "$TMP/out" && fail 'SBX_AGENT_RENEW=0 said a renewal'
grep -q '"errors":0' "$TMP/out" || fail 'SBX_AGENT_RENEW=0 counted an error'
[[ -z "$(reports)" ]] || fail "SBX_AGENT_RENEW=0 reported: $(reports)"
grep -q 'systemctl stop' "$MOCK_LOG" && fail 'SBX_AGENT_RENEW=0 stopped the worker'
[[ -f "$TMP/state/active-sbx-worker@$WA.service" ]] || fail 'SBX_AGENT_RENEW=0: the worker no longer runs'
for bad in 2 yes true ' 1'; do
  : >"$MOCK_LOG"
  rc=0; SBX_AGENT_RENEW="$bad" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted SBX_AGENT_RENEW='$bad' (rc $rc)"
  grep -q 'SBX_AGENT_RENEW must be 0' "$TMP/out" || fail "the SBX_AGENT_RENEW='$bad' refusal does not name the setting"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing SBX_AGENT_RENEW='$bad'"
done
pass 'renewal runs with SBX_AGENT_INSTALL=0 and tightened bounds; SBX_AGENT_RENEW=0 renews nothing and stops nothing; unset, empty or 1 renews; other values refused at start'

# 62b. The shared root's gate holds the agent's installs and reinstalls too (host failover §6.7): with
#      SBX_SHARED and a status other than ok, a wanted worker this host lacks is not installed (an
#      install writes the shared root and starts the unit), and a stopped shared worker whose defaults
#      changed is not reinstalled; each is held and said, and goes ahead on the first run after ok.
mkdir -p "$TMP/shared"
sai() { SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$TMP/shared" ai; }
ai_setup false
rm -f "$TMP/shared-state/.agent-held"
printf '{"state":"stale","since":5,"reason":"processes_left: x"}\n' >"$TMP/state/shared-status"
sai || fail 'the held install run failed'
[[ ! -e "$TMP/state/token-requests" ]] && ! grep -q '^install-host ' "$MOCK_LOG" || fail 'installed a worker behind a stale shared root'
grep '"agent":"held"' "$TMP/out" | jq -e --arg w "$WA" '.workers == [$w]' >/dev/null || fail "the held install is not said: $(cat "$TMP/out")"
[[ -z "$(reports)" ]] || fail "the held install was reported: $(reports)"
rm -f "$TMP/state/shared-status"
sai || fail 'the install run after ok failed'
grep -q '^install-host ' "$MOCK_LOG" && [[ "$(reports)" == 'installed attached' ]] || fail "the first run after ok did not install the worker: $(reports)"
# A stopped shared worker whose worker-defaults.env changed: held, not reinstalled or started.
renew_setup
printf 'SH_WORKSPACE_SHARED=1\n' >"$TMP/workers/$WA.env"
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
rm -f "$TMP/state/active-sbx-worker@$WA.service" "$TMP/shared-state/.agent-held"
printf '{"state":"unreachable","since":5,"reason":"probe_failed"}\n' >"$TMP/state/shared-status"
MOCK_NOW=100 sai || fail 'the held reinstall run failed'
grep -q -e '^install-host ' -e "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" && fail 'reinstalled or started a shared worker behind an unreachable shared root'
grep -q "\"agent\":\"held\".*$WA" "$TMP/out" || fail "the held reinstall is not said: $(cat "$TMP/out")"
# Running, it is left alone (recovery stops it): not drained, stopped or reinstalled.
touch "$TMP/state/active-sbx-worker@$WA.service"; printf '{"drained":true}' >"$TMP/state/drain-$WA"; rm -f "$TMP/state/drain-calls"
MOCK_NOW=100 sai || fail 'the running held reinstall run failed'
[[ ! -e "$TMP/state/drain-calls" ]] && ! grep -q -e '^install-host ' -e 'systemctl stop' "$MOCK_LOG" || fail 'drained, stopped or reinstalled a running shared worker behind a closed gate'
rm -f "$TMP/state/active-sbx-worker@$WA.service" "$TMP/state/drain-$WA" "$TMP/state/shared-status"
MOCK_NOW=100 sai || fail 'the reinstall run after ok failed'
[[ "$(grep '^install-host ' "$MOCK_LOG")" == "$INSTALL_ARGV --no-egress --force" ]] || fail "the first run after ok did not reinstall the worker: $(grep '^install-host ' "$MOCK_LOG")"
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
rm -rf "$TMP/shared" "$TMP/shared-state/.agent-held"
pass 'behind a closed shared root the agent installs no worker and reinstalls no shared one (held, said, never reported), and does both on the first run after ok'

# 30c. A stopped shared agent-installed worker gets a new token before it starts (release gate
#      2026-12-28): the one it kept names the owner epoch of its last run here, which the relay
#      refuses once a release, a drain or a takeover moved the record on. Running, it asks nothing;
#      an unshared one starts with no request; a refused renewal still starts it, on the old token.
renew_setup
mkdir -p "$TMP/shared"; rm -f "$TMP/shared-state/.agent-held" "$TMP/state/shared-status"
printf 'SH_WORKSPACE_SHARED=1\n' >"$TMP/workers/$WA.env"
rm -f "$TMP/state/active-sbx-worker@$WA.service"
MOCK_NOW=100 sai || fail 'the shared start run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] || fail "no token before the shared start: $(cat "$TMP/state/token-requests" 2>/dev/null)"
cmp -s "$TF" "$TMP/token.before" && fail 'the shared start kept the old token'
read -r t_iss _ <"$TF.times"; [[ "$t_iss" == 100 ]] || fail "the renewed token's times: $(cat "$TF.times")"
grep -q "\"agent\":\"renewed\",\"worker\":\"$WA\",\"why\":\"start\"" "$TMP/out" || fail 'the start renewal is not said'
tl="$(grep -n "workers/$WA/token" "$MOCK_LOG" | head -n 1 | cut -d: -f1)" sl="$(grep -n "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" | head -n 1 | cut -d: -f1)"
[[ "$tl" =~ ^[0-9]+$ && "$sl" =~ ^[0-9]+$ ]] && ((tl < sl)) || fail "the token was not renewed before the start (token line $tl, start line $sl)"
# Running: nothing asked.
MOCK_NOW=100 sai || fail 'the running shared run failed'
[[ ! -e "$TMP/state/token-requests" ]] || fail 'renewed the token of a running shared worker'
# Unshared and stopped: started with no request.
: >"$TMP/workers/$WA.env"; rm -f "$TMP/state/active-sbx-worker@$WA.service"
MOCK_NOW=100 sai || fail 'the unshared start run failed'
[[ ! -e "$TMP/state/token-requests" ]] && grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" || fail 'an unshared start asked for a token, or did not start'
# Shared but operator-installed (neither agent line in the manifest): started with no request.
printf 'SH_WORKSPACE_SHARED=1\n' >"$TMP/workers/$WA.env"; rm -f "$TMP/state/active-sbx-worker@$WA.service"
cp "$TMP/manifest" "$TMP/manifest.keep"; grep -vE "^agent-install(ing|ed) $WA( |\$)" "$TMP/manifest.keep" >"$TMP/manifest" || true
MOCK_NOW=100 sai || fail 'the operator-installed shared start run failed'
[[ ! -e "$TMP/state/token-requests" ]] && grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" || fail 'an operator-installed shared start asked for a token, or did not start'
mv -f "$TMP/manifest.keep" "$TMP/manifest"
# A refused renewal: started on the old token, an error line.
printf 'SH_WORKSPACE_SHARED=1\n' >"$TMP/workers/$WA.env"; rm -f "$TMP/state/active-sbx-worker@$WA.service"
cp "$TF" "$TMP/token.before"; printf 503 >"$TMP/state/token-status"; echo '{"error":"redis_unavailable"}' >"$TMP/state/token-answer"
MOCK_NOW=100 sai || fail 'the refused-renewal start run failed'
grep -q "systemctl start sbx-worker@$WA.service" "$MOCK_LOG" && cmp -s "$TF" "$TMP/token.before" || fail 'a refused renewal did not start the worker on its old token'
grep -q "token renewal for $WA refused: 503" "$TMP/out" || fail 'the refused start renewal is not an error line'
# Stopped, wanted, and its worker-defaults.env changed: reinstall_stale's install starts it, and the
# token is renewed before that install too (PR #1459 review).
rm -f "$TMP/state/token-"*; printf 'SH_WORKSPACE_SHARED=1\n' >"$TMP/workers/$WA.env"; rm -f "$TMP/state/active-sbx-worker@$WA.service"
cp "$TF" "$TMP/token.before"; printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
MOCK_NOW=200 sai || fail 'the stale-defaults shared start run failed'
[[ "$(cat "$TMP/state/token-requests" 2>/dev/null)" == "$WA" ]] || fail "no token before the stale-defaults reinstall: $(cat "$TMP/state/token-requests" 2>/dev/null)"
tl="$(grep -n "workers/$WA/token" "$MOCK_LOG" | head -n 1 | cut -d: -f1)" il="$(grep -n '^install-host ' "$MOCK_LOG" | head -n 1 | cut -d: -f1)"
[[ "$tl" =~ ^[0-9]+$ && "$il" =~ ^[0-9]+$ ]] && ((tl < il)) || fail "the token was not renewed before the reinstall (token line $tl, install line $il)"
read -r t_iss _ <"$TF.times"
grep -q "\"agent\":\"reinstalled\",\"worker\":\"$WA\"" "$TMP/out" && [[ "$t_iss" == 200 ]] || fail "the stale-defaults worker was not reinstalled on a new token (issued $t_iss)"
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
rm -f "$TMP/state/token-"*; rm -rf "$TMP/shared" "$TMP/shared-state/.agent-held"
pass 'a stopped shared agent-installed worker gets a new token before it starts (said, renewed first); a stale-defaults reinstall renews first too; a running, an unshared or an operator-installed one asks for none; a refused renewal starts it on the old token'

# 31. The long-poll wanted read (#1281, SBX_AGENT_WANTED_WAIT_S): with it, a --wanted-only run reads
#     the state with wait=0 (for its version), holds a read with since=<that version>, then reports
#     its inventory and applies the state again, until an answer carries no version (an older
#     control plane: back to the timer) or a held read fails; without it, nothing changes; bad
#     values are refused at start, before any call.
V="w1:$(printf 'a%.0s' {1..32})"
lp_reset() { : >"$MOCK_LOG"; rm -f "$TMP/state/POST_"* "$TMP/state/wanted-queries" "$TMP/state/lp-reads" "$TMP/state/lp-answer-"* \
  "$TMP/state/lp-held-fail" "$TMP/state/lp-held-reads" "$TMP/state/lp-held-"[0-9]* "$TMP/state/lp-held-status-"* \
  "$TMP/state/active-sbx-worker@sbx_t2.service"; }
: >"$TMP/workers/sbx_t2.env"
RUN_T2='"run":[{"worker":"sbx_t2","buildId":"sha256:2"}],"stop":[]'
printf '{%s}' "$RUN_T2" >"$TMP/state/wanted-answer"
lp_reset
printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-answer-1"
printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-answer-2"
SBX_AGENT_WANTED_WAIT_S=5 bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'the long-poll run failed'
[[ "$(paste -sd' ' "$TMP/state/wanted-queries")" == "wait=0 wait=5&since=$V wait=0 wait=5&since=$V wait=0" ]] ||
  fail "the long-poll reads: $(paste -sd' ' "$TMP/state/wanted-queries")"
[[ "$(grep -c 'hosts/host-1/inventory' "$MOCK_LOG")" == 3 ]] || fail 'the long-poll run did not report its inventory before each apply'
[[ "$(grep -c 'systemctl start sbx-worker@sbx_t2.service' "$MOCK_LOG")" == 1 ]] || fail 'the long-poll run started the worker more than once'
grep -q '"agent":"wanted-wait","why":"the control plane sends no wanted version: polling on the timer"' "$TMP/out" ||
  fail 'the long-poll run did not say why it ended'
grep -q '"started":1,.*"errors":0' "$TMP/out" || fail 'the long-poll summary'
grep -q '"agent":"wanted-loop","event":"start","wait":5,"for":210' "$TMP/out" || fail 'the loop did not log its start'
END_LINE="$(grep '"agent":"wanted-loop","event":"end"' "$TMP/out")" || fail 'the loop did not log its end'
[[ "$(jq -r '"\(.rounds) \(.why)"' <<<"$END_LINE")" == '2 no version' ]] || fail "the loop's end line: $END_LINE"
# The floor: two rounds answered at once still take a second each.
(($(jq -r .after <<<"$END_LINE") >= 2)) || fail "two rounds took under 2 s (no floor): $END_LINE"
lp_reset
SBX_AGENT_WANTED_WAIT_S=5 bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'the run against an older control plane failed'
[[ "$(paste -sd' ' "$TMP/state/wanted-queries")" == "wait=0" ]] || fail 'held a read against a control plane that sends no version'
grep -q 'polling on the timer' "$TMP/out" || fail 'no fallback line for an older control plane'
lp_reset
printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-answer-1"; touch "$TMP/state/lp-held-fail"
SBX_AGENT_WANTED_WAIT_S=5 bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'a failed held read failed the run'
grep -q '"agent":"error","why":"held wanted read failed: polling on the timer"' "$TMP/out" || fail 'a failed held read is not an error line'
[[ "$(grep -c 'hosts/host-1/inventory' "$MOCK_LOG")" == 1 ]] || fail 'applied again after a failed held read'
grep -q '"agent":"wanted-loop","event":"end",.*"rounds":0,"why":"held read failed"' "$TMP/out" || fail 'the end line after a failed held read'
lp_reset
bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'the default run failed'
grep -q 'wanted?' "$MOCK_LOG" && fail 'the default (SBX_AGENT_WANTED_WAIT_S unset) sent a long-poll query'
grep -q 'wanted-wait' "$TMP/out" && fail 'the default run long-polled'
for bad in 26 -1 x 01 ' 5'; do
  : >"$MOCK_LOG"
  rc=0; SBX_AGENT_WANTED_WAIT_S="$bad" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "accepted SBX_AGENT_WANTED_WAIT_S='$bad' (rc $rc)"
  grep -q 'SBX_AGENT_WANTED_WAIT_S must be' "$TMP/out" || fail "the SBX_AGENT_WANTED_WAIT_S='$bad' refusal does not name the setting"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing SBX_AGENT_WANTED_WAIT_S='$bad'"
done
for bad in 29 241 x; do
  rc=0; SBX_AGENT_WANTED_WAIT_S=5 SBX_AGENT_WANTED_LOOP_S="$bad" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] && grep -q 'SBX_AGENT_WANTED_LOOP_S must be' "$TMP/out" || fail "accepted SBX_AGENT_WANTED_LOOP_S='$bad' (rc $rc)"
done
lp_reset; printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'SBX_AGENT_WANTED_WAIT_S long-polls the wanted state (wait=0 for the version, a held read with since, then the inventory and the state again, at most once a second), logs each loop start and end, falls back to the timer without a version or on a failed held read, changes nothing unset, and refuses bad values at start'

# 31b. Each held round is one log line (#1315): its start, its length and its outcome (answer, the
#      hold's time up, or a failure with the HTTP status); a 504 is one error line naming the
#      Route's (or a proxy's) timeout and SBX_AGENT_WANTED_WAIT_S, once per 504.
V2="w1:$(printf 'b%.0s' {1..32})"
rounds_of() { grep '"agent":"wanted-round"' "$TMP/out" || true; }
round_ok() { # round_ok LINE OUTCOME STATUS: the line is a round's, with that outcome and status
  jq -e --arg o "$2" --argjson s "$3" \
    '.outcome == $o and .status == $s and .wait == 5 and (.after | type) == "number" and .after >= 0 and (.start | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"))' \
    <<<"$1" >/dev/null || fail "the round line is not ($2, $3): $1"
}
lp_reset; printf '{%s}' "$RUN_T2" >"$TMP/state/wanted-answer"
# Held read 1: the hold runs out (the same version); 2: the state changed; then no version (the end).
printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-answer-1"
printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-answer-2"
printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-held-1"
printf '{%s,"version":"%s"}' "$RUN_T2" "$V2" >"$TMP/state/lp-held-2"
SBX_AGENT_WANTED_WAIT_S=5 bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'the round-line run failed'
[[ "$(rounds_of | wc -l | tr -d ' ')" == 2 ]] || fail "not one round line per held read: $(rounds_of)"
round_ok "$(rounds_of | sed -n 1p)" time-up 200
round_ok "$(rounds_of | sed -n 2p)" answer 200
grep -q "Route's" "$TMP/out" && fail 'a timeout hint without a 504'
grep -q '"errors":0' "$TMP/out" || fail 'answered rounds counted as errors'
# A 504: the round line says so, and one error line names the likely cause and the setting.
lp_reset; printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-answer-1"; echo 504 >"$TMP/state/lp-held-status-1"
SBX_AGENT_WANTED_WAIT_S=5 bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'a 504 failed the run'
[[ "$(rounds_of | wc -l | tr -d ' ')" == 1 ]] || fail "the 504's round lines: $(rounds_of)"
round_ok "$(rounds_of)" failed 504
[[ "$(grep -c '"agent":"error"' "$TMP/out")" == 1 ]] || fail 'a 504 is not exactly one error line'
grep '"agent":"error"' "$TMP/out" | grep "504" | grep "Route's (or a proxy's) timeout is likely below the hold" | grep -q 'SBX_AGENT_WANTED_WAIT_S=5' ||
  fail "the 504's error line does not name the timeout and the setting"
grep -q '"agent":"wanted-loop","event":"end",.*"rounds":0,"why":"held read failed"' "$TMP/out" || fail 'the end line after a 504'
grep -q '"errors":1' "$TMP/out" || fail 'a 504 is not one error in the summary'
# Another status (503) and no answer at all: a round line with the status, the plain error line.
for st in 503 000; do
  lp_reset; printf '{%s,"version":"%s"}' "$RUN_T2" "$V" >"$TMP/state/lp-answer-1"; echo "$st" >"$TMP/state/lp-held-status-1"
  SBX_AGENT_WANTED_WAIT_S=5 bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail "a held $st failed the run"
  round_ok "$(rounds_of)" failed "$((10#$st))"
  grep -q '"agent":"error","why":"held wanted read failed: polling on the timer"' "$TMP/out" || fail "a held $st is not the plain error line"
  grep -q "Route's" "$TMP/out" && fail "a timeout hint for a held $st"
done
lp_reset; printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'each held wanted read logs one round line (start, length, outcome answer, time-up or failed, the HTTP status); a 504 is one error line naming the Route'"'"'s timeout and SBX_AGENT_WANTED_WAIT_S'

# 64-72. The maintenance drain (host failover §6.5, plan 4c D5): for each wanted answer's `drain` entry
#     the agent asks the worker to drain (POST /drain on its control socket) until it answers
#     drained, then stops it and checks the stop (Result success, ExecMainStatus 0, NRestarts as when
#     first asked, both cgroups empty) before it reports `released` with the owner epoch; an
#     inactive, never-asked unit with empty cgroups and an ok gate is released idle. Anything else is
#     `drain_failed`, said once, and never a release. The drain file ($SBX_SRV/drain/<worker>)
#     remembers the ask; a worker that is in `run` again with one is undone (DELETE /drain) or
#     stopped and started again; a run worker with none is sent DELETE /drain on the run's first
#     activation (a lost file).
DSH="$TMP/dshared"
mkdir -p "$DSH"
WD=sbx_dr1 HD="sha256:$(printf 'd%.0s' {1..64})"
UD="sbx-worker@$WD.service" DF="$TMP/srv/drain/$WD" DCG="$SYS/sys/fs/cgroup/sbx.slice/sbx-$WD.slice"
POST_LINE="curl -fsS --max-time 5 --unix-socket /run/sbx/workers/$WD/control.sock -X POST -d {\"graceSeconds\":30} http://localhost/drain"
DELETE_LINE="curl -fsS --max-time 5 --unix-socket /run/sbx/workers/$WD/control.sock -X DELETE http://localhost/drain"
dr_answer() { # dr_answer [drain|run]: WD in the answer's drain (epoch 3, grace 30) or back in run
  if [[ "${1:-drain}" == run ]]; then
    jq -n --arg h "$HD" --arg w "$WD" '{run: [{template: "tpl-d", buildId: $h, worker: $w}], stop: [], starting: []}' >"$TMP/state/wanted-answer"
  else
    jq -n --arg h "$HD" --arg w "$WD" '{run: [], stop: [], starting: [], drain: [{worker: $w, buildId: $h, ownerEpoch: 3, graceSeconds: 30, since: 1000}]}' \
      >"$TMP/state/wanted-answer"
  fi
}
dr_setup() { # dr_setup: WD a shared worker, running, its cgroups empty, no drain file, in the answer's drain; the host armed, its gate ok since 1
  rm -f "$TMP/state/active-"* "$TMP/state/ctl-"* "$TMP/state/state-"* "$TMP/state/result-"* "$TMP/state/status-"* \
    "$TMP/state/nrestarts-"* "$TMP/state/inv-"* "$TMP/state/release-"* "$TMP/state/drain-"* "$TMP/state/shared-status" \
    "$TMP/state/fail-stop-"* "$TMP/state/stop-nrestarts-"* "$TMP/state/stop-inv-"* "$TMP/state/stop-gate-"* \
    "$TMP/state/exit-at-"* "$TMP/srv/start-times" "$TMP/workers/"* "$TMP/manifest"
  rm -rf "$TMP/srv/drain" "$DCG" "$TMP/shared-state/.agent-held"
  mkdir -p "$TMP/shared-state" && echo '{"since":1}' >"$TMP/shared-state/armed"
  printf 'SH_WORKSPACE_SHARED=1\n' >"$TMP/workers/$WD.env"
  touch "$TMP/state/active-$UD"
  mkdir -p "$DCG/$UD" "$DCG/pool-1"
  echo 'populated 0' >"$DCG/$UD/cgroup.events"
  echo 'populated 0' >"$DCG/pool-1/cgroup.events"
  dr_answer
}
dr_run() { : >"$TMP/state/worker-reports"; rm -f "$TMP/state/ctl-calls" "$TMP/state/drain-calls"; SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$DSH" wo; }
dreports() { jq -cs --arg h "$HD" 'map(select(.buildId == $h))' "$TMP/state/worker-reports"; }
ctl() { [[ ! -f "$TMP/state/ctl-calls" ]] || tr '\n' '|' <"$TMP/state/ctl-calls"; }
said() { grep -c "\"agent\":\"$1\"" "$TMP/out" || true; }
DRAINING='{"state":"draining","since":1000,"inFlight":1,"leaseVMs":2}'
DRAINED='{"state":"drained","leasesEnded":2,"leasesLeftOpen":0,"execsCut":0}'
RELEASED="[{\"buildId\":\"$HD\",\"event\":\"released\",\"ownerEpoch\":3}]"

# 64. the inventory says it drains; an answer without `drain` asks nothing; a worker answering
#     draining is asked again each run, never stopped, and the line is said once while it holds
dr_setup
dr_answer run
dr_run || fail 'the run without a drain failed'
jq -e '.limits.drain == true' "$INV" >/dev/null || fail "the inventory does not say drain true: $(jq -c .limits "$INV")"
[[ "$(ctl)" != *POST* && ! -e "$DF" ]] || fail "an answer without drain asked a drain: $(ctl)"
dr_answer
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the draining run failed'
grep -qxF -- "$POST_LINE" "$MOCK_LOG" || fail "POST /drain was not called as D4 says: $(grep -- '--unix-socket' "$MOCK_LOG")"
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'stopped a worker that is still draining'
[[ "$(dreports)" == '[]' ]] || fail "a draining worker was reported: $(dreports)"
grep '"agent":"draining"' "$TMP/out" | jq -e --arg w "$WD" '. == {agent: "draining", worker: $w, inFlight: 1, leaseVMs: 2}' >/dev/null ||
  fail "the draining line: $(grep draining "$TMP/out")"
[[ "$(awk -F '\t' '{ print $1 " " $2 }' "$DF")" == "$HD 3" && "$(awk -F '\t' '{ print $3 }' "$DF")" =~ ^[0-9]+$ ]] || fail "the drain file: $(cat "$DF")"
[[ "$( { stat -c %a "$DF" 2>/dev/null || stat -f %Lp "$DF"; } )" == 600 ]] || fail 'the drain file is not 0600'
dr_run || fail 'the second draining run failed'
grep -qxF -- "$POST_LINE" "$MOCK_LOG" || fail 'a draining worker was not asked again'
[[ "$(said draining)" == 0 ]] || fail 'the same draining line was said twice'
printf '{"state":"draining","since":1000,"inFlight":0,"leaseVMs":1}' >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the third draining run failed'
[[ "$(said draining)" == 1 ]] || fail 'a changed draining line was not said'
pass 'the inventory says drain; an answer without drain asks nothing; a draining worker is asked again each run, not stopped, said once per change, its ask kept 0600'

# 65. drained: stopped, checked, released with the owner epoch; the file goes on the move
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the drained run failed'
grep -q "systemctl stop $UD" "$MOCK_LOG" || fail 'the drained worker was not stopped'
grep -q "systemctl show -p ActiveState -p Result -p ExecMainStatus -p NRestarts -p InvocationID $UD" "$MOCK_LOG" || fail 'the stop was not checked'
[[ "$(dreports)" == "$RELEASED" ]] || fail "the release: $(dreports)"
grep '"agent":"released"' "$TMP/out" | jq -e --arg w "$WD" '. == {agent: "released", worker: $w, to: "host-2", ownerEpoch: 4}' >/dev/null ||
  fail "the released line: $(grep released "$TMP/out")"
[[ ! -e "$DF" ]] || fail 'the drain file outlived the move'
grep -q '"drained":1' "$TMP/out" || fail 'the release is not counted in the summary'
# An idle worker answers drained at its first ask: one run.
dr_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the first-ask drained run failed'
[[ "$(dreports)" == "$RELEASED" && ! -e "$DF" ]] || fail "a worker drained at its first ask was not released in that run: $(dreports)"
pass 'a drained worker is stopped, its stop checked, and its build released with the owner epoch; the move removes its drain file'

# 66. a stop that is not clean is drain_failed unit_failed, said once, never a release: a fence
#     (76) or relay loss (75) after the worker's checks, a failed Result, a restart (NRestarts)
for c in 'exit-code 76' 'success 75' 'exit-code 0' 'timeout 0'; do
  dr_setup
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
  echo "${c% *}" >"$TMP/state/result-$UD"; echo "${c#* }" >"$TMP/state/status-$UD"
  dr_run || fail "the run with a stop of $c failed"
  [[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: ${c% *}/${c#* }\"}]" ]] || fail "a stop of $c: $(dreports)"
  [[ "$(said drain_failed)" == 1 ]] || fail "a stop of $c is not said"
  # Listed again (the same drain: a control plane that restarted): told again, said once, never asked.
  dr_run || fail "the second run with a stop of $c failed"
  [[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: ${c% *}/${c#* }\"}]" ]] ||
    fail "a stop of $c listed again was not told again: $(dreports)"
  [[ "$(said drain_failed)" == 0 && "$(ctl)" != *POST* ]] || fail "a stop of $c was said or asked again: $(ctl)"
done
# Restarted by systemd between the drained answer and the stop (NRestarts moved): unit_failed, not
# a release, though the stop it then saw was clean.
dr_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
echo 1 >"$TMP/state/stop-nrestarts-$UD"
dr_run || fail 'the run with a restart before the stop failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: restarted\"}]" ]] || fail "a unit restarted since the ask: $(dreports)"
# Another process stopped (its InvocationID not the asked one's: systemd keeps it once inactive).
dr_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
echo inv2 >"$TMP/state/stop-inv-$UD"
dr_run || fail 'the run with another invocation stopped failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: restarted\"}]" ]] || fail "another invocation stopped: $(dreports)"
# The stop fails: unit_failed stop failed, never released.
dr_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
touch "$TMP/state/fail-stop-$UD"
dr_run || fail 'the run with a failed stop failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: stop failed\"}]" ]] || fail "a failed stop: $(dreports)"
# A gate that closes during the stop (a peer's cut): the release is held, the stop kept; sent once
# the gate is ok again.
dr_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
printf '{"state":"recovering","since":7,"reason":"fence"}\n' >"$TMP/state/stop-gate-$UD"
dr_run || fail 'the run with the gate closing mid-pass failed'
[[ "$(dreports)" == '[]' && -e "$DF" ]] || fail "a release behind a gate closed mid-pass: $(dreports)"
rm -f "$TMP/state/shared-status" "$TMP/state/stop-gate-$UD"
dr_run || fail 'the run after the gate reopened failed'
[[ "$(dreports)" == "$RELEASED" && ! -e "$DF" ]] || fail "the held release was not sent once the gate reopened: $(dreports)"
pass 'a stop whose Result is not success, whose ExecMainStatus is not 0 (76, 75), whose unit restarted (NRestarts, InvocationID) or failed to stop is drain_failed unit_failed, told again while listed and said once; a gate that closes mid-pass holds the release'

# 67. a worker that dies mid-drain, or is restarted fresh by systemd, is drain_failed unit_failed:
#     never released idle, its new process never asked
dr_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the ask before the exit failed'
rm -f "$TMP/state/active-$UD"; echo failed >"$TMP/state/state-$UD"; echo exit-code >"$TMP/state/result-$UD"; echo 76 >"$TMP/state/status-$UD"
dr_run || fail 'the run after an exit 76 failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: exit-code/76\"}]" ]] || fail "a worker that exited 76 mid-drain: $(dreports)"
[[ "$(ctl)" != *POST* ]] || fail 'asked a failed unit to drain'
# Restarted by Restart=on-failure, a fresh worker that is not draining: never asked, never released.
dr_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the ask before the restart failed'
echo 1 >"$TMP/state/nrestarts-$UD"; printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the run after a restart failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: restarted\"}]" ]] || fail "a restarted worker: $(dreports)"
[[ "$(ctl)" != *POST* ]] && ! grep -q "systemctl stop $UD" "$MOCK_LOG" || fail "asked or stopped the restarted worker: $(ctl)"
# The same, told by its invocation alone (a manual restart leaves NRestarts as it was).
dr_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the ask before the manual restart failed'
echo inv2 >"$TMP/state/inv-$UD"
dr_run || fail 'the run after a manual restart failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: restarted\"}]" && "$(ctl)" != *POST* ]] ||
  fail "a manually restarted worker: $(dreports) $(ctl)"
# Asked, then stopped cleanly by someone else (success/0): released idle only when the armed host's
# gate reopened after its exit (a recovery cut and probed again since); otherwise unit_failed, an
# unarmed host's included.
for c in 'armed 1000 released' 'armed 400 failed' 'unarmed 1000 failed'; do
  read -r arm gs outcome <<<"$c"
  dr_setup
  printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
  dr_run || fail "the ask before the outside stop ($c) failed"
  rm -f "$TMP/state/active-$UD"; echo 500 >"$TMP/state/exit-at-$UD"
  printf '{"state":"ok","since":%s}\n' "$gs" >"$TMP/state/shared-status"
  [[ "$arm" == armed ]] || rm -f "$TMP/shared-state/armed"
  dr_run || fail "the run after the outside stop ($c) failed"
  if [[ "$outcome" == released ]]; then want="[{\"buildId\":\"$HD\",\"event\":\"released\",\"ownerEpoch\":3,\"idle\":true}]"
  else want="[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: success/0\"}]"; fi
  [[ "$(dreports)" == "$want" ]] || fail "an asked unit stopped outside the drain ($c): $(dreports)"
done
# The same release-worthy stop (an armed host, a cut since the exit) with a cgroup still populated
# (a pool-N VM, or the unit's own): drain_failed cgroup_left, never released.
for cg in pool-1 "$UD"; do
  dr_setup
  printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
  dr_run || fail "the ask before the outside stop with $cg left failed"
  rm -f "$TMP/state/active-$UD"; echo 500 >"$TMP/state/exit-at-$UD"
  printf '{"state":"ok","since":1000}\n' >"$TMP/state/shared-status"
  echo 'populated 1' >"$DCG/$cg/cgroup.events"
  dr_run || fail "the run after the outside stop with $cg left failed"
  [[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"cgroup_left\"}]" ]] ||
    fail "an asked unit stopped outside the drain, $cg still populated: $(dreports)"
done
pass 'a worker that dies mid-drain or is restarted (NRestarts, invocation) is drain_failed unit_failed, the new process never asked; one stopped outside the drain is released idle only after a cut since its exit on an armed host, and never with a cgroup left'

# 68. a cgroup left populated (a pool-N VM, or the unit's own) is drain_failed cgroup_left
for cg in pool-1 "$UD"; do
  dr_setup
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
  echo 'populated 1' >"$DCG/$cg/cgroup.events"
  dr_run || fail "the run with $cg populated failed"
  [[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"cgroup_left\"}]" ]] || fail "$cg populated: $(dreports)"
done
pass 'a populated pool-N or unit cgroup after the stop is drain_failed cgroup_left, never released'

# 69. an inactive unit never asked, its cgroups empty and the gate ok, is released idle; behind a
#     gate not ok nothing is asked or reported; a 404 is worker_too_old and no answer no_answer,
#     nothing stopped
dr_setup
rm -f "$TMP/state/active-$UD"
dr_run || fail 'the idle run failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"released\",\"ownerEpoch\":3,\"idle\":true}]" ]] || fail "the idle release: $(dreports)"
[[ "$(ctl)" == '' && ! -e "$DF" ]] || fail "an idle unit was asked: $(ctl)"
# Never asked, its last exit not clean (a fence's 76): released idle only after a cut since that exit
# on an armed host; an unarmed host's, or one whose gate opened before the exit, is unit_failed.
for c in 'armed 1000 released' 'armed 400 failed' 'armed 500 failed' 'unarmed 1000 failed'; do
  read -r arm gs outcome <<<"$c"
  dr_setup
  rm -f "$TMP/state/active-$UD"; echo failed >"$TMP/state/state-$UD"; echo exit-code >"$TMP/state/result-$UD"; echo 76 >"$TMP/state/status-$UD"
  echo 500 >"$TMP/state/exit-at-$UD"
  printf '{"state":"ok","since":%s}\n' "$gs" >"$TMP/state/shared-status"
  [[ "$arm" == armed ]] || rm -f "$TMP/shared-state/armed"
  dr_run || fail "the idle run with an exit 76 ($c) failed"
  if [[ "$outcome" == released ]]; then want="[{\"buildId\":\"$HD\",\"event\":\"released\",\"ownerEpoch\":3,\"idle\":true}]"
  else want="[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: exit-code/76\"}]"; fi
  [[ "$(dreports)" == "$want" ]] || fail "an idle unit that exited 76 ($c): $(dreports)"
done
# Its Result success but its status not 0 (a relay loss's 75): not clean.
dr_setup
rm -f "$TMP/state/active-$UD"; echo 75 >"$TMP/state/status-$UD"
dr_run || fail 'the idle run with an exit 75 failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: success/75\"}]" ]] || fail "an idle unit that exited 75: $(dreports)"
dr_setup
rm -f "$TMP/state/active-$UD"
echo 'populated 1' >"$DCG/pool-1/cgroup.events"
dr_run || fail 'the idle run with a VM left failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"cgroup_left\"}]" ]] || fail "an idle unit with a VM left: $(dreports)"
for st in active inactive; do
  dr_setup
  [[ "$st" == active ]] || rm -f "$TMP/state/active-$UD"
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
  printf '{"state":"recovering","since":7,"reason":"fence"}\n' >"$TMP/state/shared-status"
  dr_run || fail "the $st run behind a recovering gate failed"
  [[ "$(dreports)" == '[]' && "$(ctl)" == '' ]] && ! grep -q "systemctl stop $UD" "$MOCK_LOG" || fail "an $st worker behind a recovering gate: $(dreports) $(ctl)"
done
dr_setup
echo 404 >"$TMP/state/ctl-post-status-$WD"
dr_run || fail 'the 404 run failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"worker_too_old\"}]" ]] || fail "a 404: $(dreports)"
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'stopped a worker too old to drain'
# Listed again after it: the same drain (since and grace unchanged: a control plane that restarted
# and forgot the failure) is told the failure again each run; another one (an undrain and a drain:
# a new since; or an edited grace) is a new attempt, asked afresh.
rm -f "$TMP/state/ctl-post-status-$WD"; printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
for r in 1 2; do
  dr_run || fail "the same drain's run $r after a failure failed"
  [[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"worker_too_old\"}]" && "$(ctl)" != *POST* ]] ||
    fail "the same drain listed again (run $r): $(dreports) $(ctl)"
done
for edit in '.drain[0].since = 2000' '.drain[0].graceSeconds = 60'; do
  dr_setup
  echo 404 >"$TMP/state/ctl-post-status-$WD"
  dr_run || fail "the failure before \`$edit\` failed"
  rm -f "$TMP/state/ctl-post-status-$WD"; printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
  jq "$edit" "$TMP/state/wanted-answer" >"$TMP/wa.tmp" && mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
  dr_run || fail "the run after \`$edit\` failed"
  [[ "$(ctl)" == *POST* && "$(dreports)" == "$RELEASED" ]] || fail "a new drain after a failure (\`$edit\`) was not tried afresh: $(dreports) $(ctl)"
done
dr_setup
dr_run || fail 'the no-socket run failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"no_answer\"}]" ]] || fail "no socket: $(dreports)"
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'stopped a worker that did not answer'
# An unshared worker on a shared host keeps its workspaces local: never asked, never released.
dr_setup
printf 'SH_WORKSPACE_SHARED=0\n' >"$TMP/workers/$WD.env"
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the unshared run failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"not_shared\"}]" && "$(ctl)" == '' ]] || fail "an unshared worker: $(dreports) $(ctl)"
pass 'an idle unit is released idle (a VM left: cgroup_left); behind a gate not ok nothing is asked or reported; a 404 is worker_too_old, no answer no_answer, an unshared worker not_shared, nothing stopped'

# 70. a refused release is kept and sent again after the same checks (live, no answer) until it is
#     taken; stale or missing forgets it; each refusal said once
dr_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
echo 409 >"$TMP/state/release-status"; echo '{"error":"release_refused","reason":"live","message":"x"}' >"$TMP/state/release-answer"
dr_run || fail 'the live run failed'
[[ "$(dreports)" == "$RELEASED" && -e "$DF" ]] || fail "a live refusal: $(dreports)"
grep '"agent":"release_refused"' "$TMP/out" | jq -e --arg w "$WD" '. == {agent: "release_refused", worker: $w, reason: "live"}' >/dev/null || fail 'the refusal is not said'
dr_run || fail 'the second live run failed'
[[ "$(dreports)" == "$RELEASED" && "$(said release_refused)" == 0 ]] || fail "the live release was not sent again, or said twice: $(dreports)"
[[ "$(ctl)" != *POST* ]] || fail 'asked a stopped worker to drain again'
grep -q "systemctl show -p ActiveState -p Result -p ExecMainStatus -p NRestarts -p InvocationID $UD" "$MOCK_LOG" || fail 'the re-sent release was not checked again'
# The checks again: a unit started since (by hand) is no release.
touch "$TMP/state/active-$UD"
dr_run || fail 'the run with the unit started again failed'
[[ "$(dreports)" == "[{\"buildId\":\"$HD\",\"event\":\"drain_failed\",\"reason\":\"unit_failed: active\"}]" ]] || fail "a unit running again: $(dreports)"
# No answer: kept, an error; sent again, taken.
dr_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
echo 000 >"$TMP/state/release-status"
dr_run || fail 'the unanswered release run failed'
[[ "$(dreports)" == "$RELEASED" && -e "$DF" ]] || fail "an unanswered release: $(dreports)"
grep -q '"agent":"error".*release of build' "$TMP/out" || fail 'an unanswered release is not an error line'
rm -f "$TMP/state/release-status"
dr_run || fail 'the release run after no answer failed'
[[ "$(dreports)" == "$RELEASED" && ! -e "$DF" ]] && grep -q '"agent":"released"' "$TMP/out" || fail "the release was not taken on its re-send: $(dreports)"
for r in stale missing; do
  dr_setup
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
  echo 409 >"$TMP/state/release-status"; printf '{"error":"release_refused","reason":"%s"}' "$r" >"$TMP/state/release-answer"
  dr_run || fail "the $r run failed"
  [[ ! -e "$DF" ]] || fail "a $r refusal kept the drain file"
  [[ "$(said release_refused)" == 1 ]] || fail "a $r refusal is not said"
done
pass 'a refused release (live, no answer) is kept and sent again after the same checks until taken; stale or missing forgets it; each refusal said once'

# 71. back in run (an undrain, or a drain_failed hold): DELETE /drain; undone, the file goes and it
#     runs on; not undone (closed), it is stopped and started again; its unit gone (a failed drain),
#     it is started; a run worker with no file gets DELETE /drain too (a lost file)
dr_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the ask before the undrain failed'
dr_answer run
printf '{"undone":true}' >"$TMP/state/ctl-delete-$WD"
dr_run || fail 'the undone run failed'
grep -qxF -- "$DELETE_LINE" "$MOCK_LOG" || fail "DELETE /drain was not sent: $(ctl)"
[[ ! -e "$DF" ]] && ! grep -q "systemctl stop $UD" "$MOCK_LOG" || fail 'an undone drain kept its file or stopped the worker'
dr_answer
dr_run || fail 'the ask before the closed undrain failed'
dr_answer run
printf '{"undone":false,"state":"drained"}' >"$TMP/state/ctl-delete-$WD"
dr_run || fail 'the closed undo run failed'
grep -q "systemctl stop $UD" "$MOCK_LOG" && grep -q "systemctl start $UD" "$MOCK_LOG" || fail 'a closed worker was not stopped and started again'
[[ ! -e "$DF" && -f "$TMP/state/active-$UD" ]] || fail 'a closed worker kept its file or is not running'
[[ "$(jq -rs 'map(.event) | join(" ")' "$TMP/state/worker-reports")" == 'detached attached' ]] || fail "the undo's reports: $(cat "$TMP/state/worker-reports")"
# Undrained while its fence runs: not stopped mid-fence; the file stays until the fence's exit.
dr_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the ask before the fencing undrain failed'
dr_answer run
printf '{"undone":false,"state":"fencing"}' >"$TMP/state/ctl-delete-$WD"
dr_run || fail 'the fencing undo run failed'
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'an undrain stopped a fencing worker'
[[ -e "$DF" ]] || fail "an undrain of a fencing worker dropped its drain file"
# After a drain_failed (the unit exited 76 and stayed failed): started again, the file gone.
dr_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the ask before the failure failed'
rm -f "$TMP/state/active-$UD"; echo exit-code >"$TMP/state/result-$UD"; echo 76 >"$TMP/state/status-$UD"
dr_run || fail 'the failure run failed'
dr_answer run
dr_run || fail 'the run after the drain_failed failed'
grep -q "systemctl start $UD" "$MOCK_LOG" && [[ ! -e "$DF" ]] || fail 'the worker was not started again after a failed drain'
# A lost file: a running run worker on a shared host is sent DELETE /drain; one that will not serve
# again is stopped and started; one that serves is left; without SBX_SHARED nothing is sent.
dr_setup
dr_answer run
printf '{"undone":false,"state":"draining"}' >"$TMP/state/ctl-delete-$WD"
dr_run || fail 'the lost-file run failed'
grep -qxF -- "$DELETE_LINE" "$MOCK_LOG" || fail 'a run worker with no drain file was not sent DELETE /drain'
grep -q "systemctl stop $UD" "$MOCK_LOG" && grep -q "systemctl start $UD" "$MOCK_LOG" || fail 'a draining worker with no file was not stopped and started again'
printf '{"undone":true}' >"$TMP/state/ctl-delete-$WD"
dr_run || fail 'the lost-file run with a serving worker failed'
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'stopped a serving worker with no drain file'
# A fencing worker (its fence's closed pool also answers {"undone":false}) is left to the fence's exit,
# neither stopped as a lost drain nor started (rossoctl/moca#1471).
dr_setup
dr_answer run
printf '{"undone":false,"state":"fencing"}' >"$TMP/state/ctl-delete-$WD"
dr_run || fail 'the lost-file run with a fencing worker failed'
grep -qxF -- "$DELETE_LINE" "$MOCK_LOG" || fail 'a fencing worker with no drain file was not asked'
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'the lost-drain sweep stopped a fencing worker'
grep -q 'a drain with no drain file' "$TMP/out" && fail 'a fencing worker was logged as a drain with no drain file'
# One the answer also lists in `preempt` (a drain-if-idle mark from a stop that failed answers
# {"undone":false} too): left to preemption, neither sent DELETE /drain nor stopped as a lost drain.
dr_setup
dr_answer run
jq --arg h "$HD" --arg w "$WD" '.preempt = [{template: "tpl-d", buildId: $h, worker: $w, for: "sha256:x"}]' "$TMP/state/wanted-answer" >"$TMP/wa.tmp" &&
  mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
printf '{"undone":false,"state":"draining"}' >"$TMP/state/ctl-delete-$WD"
printf '{"drained":false,"inFlight":1,"leaseVMs":0}' >"$TMP/state/drain-$WD"
dr_run || fail 'the lost-file run with a preempt ask failed'
grep -qxF -- "$DELETE_LINE" "$MOCK_LOG" && fail 'a worker with a preempt ask was swept as a lost drain'
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'a busy worker with a preempt ask was stopped'
grep -q 'a drain with no drain file' "$TMP/out" && fail 'a preempt ask was logged as a drain with no drain file'
grep -q '"agent":"preempt_refused"' "$TMP/out" || fail 'the preempt ask was not handled by preemption'
rm -f "$TMP/state/ctl-calls"
wo || fail 'the unshared lost-file run failed'
[[ "$(ctl)" == '' ]] || fail "DELETE /drain was sent without SBX_SHARED: $(ctl)"
# Behind a closed gate: neither the undo nor the sweep sends anything, stops or starts; the file is kept.
for f in file none; do
  dr_setup
  if [[ "$f" == file ]]; then printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"; dr_run || fail 'the ask before the gated undo failed'; fi
  dr_answer run
  printf '{"undone":false,"state":"drained"}' >"$TMP/state/ctl-delete-$WD"
  printf '{"state":"recovering","since":7,"reason":"fence"}\n' >"$TMP/state/shared-status"
  dr_run || fail "the gated undo run ($f) failed"
  [[ "$(ctl)" == '' ]] && ! grep -qE "systemctl (stop|start) $UD" "$MOCK_LOG" || fail "an undo behind a closed gate ($f): $(ctl)"
  [[ "$f" == none || -e "$DF" ]] || fail 'an undo behind a closed gate dropped the drain file'
done
pass 'a run worker with a drain file is undone (DELETE /drain), or stopped and started again when closed or failed; one with none is sent DELETE /drain (a lost file), only on a shared host and not while a preempt ask lists it; behind a closed gate neither is'

# 72. a worker both in preempt and in drain is drained, not preempted
dr_setup
jq --arg h "$HD" --arg w "$WD" '.preempt = [{template: "tpl-d", buildId: $h, worker: $w, for: "sha256:x"}]' "$TMP/state/wanted-answer" >"$TMP/wa.tmp" &&
  mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
printf '{"drained":true}' >"$TMP/state/drain-$WD"; printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the preempt-and-drain run failed'
[[ ! -e "$TMP/state/drain-calls" && "$(ctl)" == *POST* ]] || fail "a worker in preempt and drain was preempted: $(ctl)"
grep -q "systemctl stop $UD" "$MOCK_LOG" && fail 'a draining worker in preempt was stopped'
[[ "$(dreports)" == '[]' ]] || fail "a worker in preempt and drain was reported: $(dreports)"
[[ "$(said preempt_skipped)" == 1 ]] || fail 'the preempt skip is not said'
dr_run || fail 'the second preempt-and-drain run failed'
[[ "$(said preempt_skipped)" == 0 ]] || fail 'the preempt skip was said twice'
# A malformed entry: an error line, nothing asked.
dr_setup
jq '.drain[0].ownerEpoch = "3"' "$TMP/state/wanted-answer" >"$TMP/wa.tmp" && mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
dr_run || fail 'the malformed drain run failed'
[[ "$(ctl)" == '' ]] && grep -q '"agent":"error","why":"a drain entry is malformed' "$TMP/out" || fail "a malformed drain entry was asked: $(ctl)"
# A worker in both run and drain is not started by the start loop.
dr_setup
rm -f "$TMP/state/active-$UD"; echo exit-code >"$TMP/state/result-$UD"; echo 1 >"$TMP/state/status-$UD"
jq --arg h "$HD" --arg w "$WD" '.run = [{template: "tpl-d", buildId: $h, worker: $w}]' "$TMP/state/wanted-answer" >"$TMP/wa.tmp" &&
  mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
dr_run || fail 'the run-and-drain run failed'
grep -q "systemctl start $UD" "$MOCK_LOG" && fail 'the start loop started a worker listed in drain'
# A drain file that cannot be written: an error line, the worker not asked.
dr_setup
mkdir -p "$TMP/srv"; : >"$TMP/srv/drain"
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$WD"
dr_run || fail 'the unwritable drain file run failed'
[[ "$(ctl)" == '' && "$(dreports)" == '[]' ]] || fail "asked with no drain file written: $(ctl)"
grep -q "\"why\":\"the drain file of worker $WD could not be written: not asked to drain\"" "$TMP/out" || fail 'the unwritable drain file is not an error line'
rm -f "$TMP/srv/drain"
rm -rf "$TMP/srv/drain" "$DCG"; rm -f "$TMP/workers/"* "$TMP/state/active-"* "$TMP/state/ctl-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'a worker in both preempt and drain is drained, not preempted (said once); one in run and drain is not started; an unwritable drain file asks nothing; a malformed drain entry is an error line, nothing asked'

# 73. a worker whose worker-defaults.env changed is drain_builds' alone while it is listed in drain:
#     not asked drain-if-idle, stopped or reinstalled (reinstall_stale), but asked to drain
renew_setup
rm -f "$TMP/state/drain-"* "$TMP/state/ctl-"*
rm -rf "$TMP/srv/drain"
printf 'SH_WORKSPACE_SHARED=1\n' >>"$TMP/workers/$WA.env"
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
printf '{"drained":true}' >"$TMP/state/drain-$WA"; printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WA"
jq -n --arg h "$HA" --arg w "$WA" '{run: [], stop: [], starting: [], drain: [{worker: $w, buildId: $h, ownerEpoch: 3, graceSeconds: 30, since: 1000}]}' \
  >"$TMP/state/wanted-answer"
SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$DSH" MOCK_NOW=100 ai || fail 'the stale drained run failed'
grep -q -- '-X POST http://localhost/drain-if-idle' "$MOCK_LOG" && fail 'a worker being drained was asked drain-if-idle for its reinstall'
grep -q '^install-host ' "$MOCK_LOG" && fail 'a worker being drained was reinstalled'
grep -q "systemctl stop sbx-worker@$WA.service" "$MOCK_LOG" && fail 'a draining worker was stopped for its reinstall'
grep -q "^POST $WA " "$TMP/state/ctl-calls" || fail 'a stale worker in drain was not asked to drain'
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
rm -rf "$TMP/srv/drain" "$DSH"; rm -f "$TMP/state/ctl-"* "$TMP/state/drain-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'a stale-defaults worker listed in drain is drained, never drain-if-idled, stopped or reinstalled for its defaults'

# 74-82. The migration (host failover plan 5, D8, D10, D12; the agent contract of its Task 8): a
#     `migrate` entry's old worker is drained over its control socket (unshared: no not_shared),
#     stopped, disabled and its stop checked, in either unit; only the --once unit checks the stop
#     again, runs the prechecks and moves the workspaces (migrate-workspaces.sh, the real one, behind
#     a wrapper that logs it), never restarts the target (a moved open lease is its worker's to end),
#     and reports `migrated`; a
#     refusal or an entry that leaves before `migrated` moves the keys back and only then starts the
#     old unit; an undo drains the target and moves exactly the listed keys back; done, undone and
#     undo_ended are acknowledged, the last once rolled forward.
DSH="$TMP/dshared"
MW=sbx_mig_old MTW=sbx_default_0123456789ab MTH="sha256:$(printf 'e%.0s' {1..64})"
OLDR="$TMP/srv/workspaces/$MW" NEWR="$DSH/workspaces/$MTW" MJ="$TMP/srv/migrate/$MW"
MU="sbx-worker@$MW.service" MTU="sbx-worker@$MTW.service"
cat >"$TMP/bin/mig-wrap" <<MOCK
#!/usr/bin/env bash
# migrate-workspaces.sh, logged; MOCK_MIG_BUDGET0 makes its budget 0 (one key a run).
printf 'migrate-workspaces %s\n' "\$*" >>"\$MOCK_LOG"
args=(); for a in "\$@"; do args+=("\$a"); done
if [[ -n "\${MOCK_MIG_BUDGET0:-}" ]]; then for ((i = 0; i < \${#args[@]}; i++)); do [[ "\${args[\$i]}" != --budget ]] || args[\$((i + 1))]=0; done; fi
exec bash "$SRC/deploy/sbx/migrate-workspaces.sh" "\${args[@]}"
MOCK
chmod +x "$TMP/bin/mig-wrap"
MIG_OWNED='{"host":"host-1","epoch":4}'
mig_answer() { # mig_answer STATE [ATTEMPT] [UNDO] [KEYS_JSON] [OUTCOME]: the answer's one migrate entry, the target in run;
  # an undoing one with toOwner $MIG_OWNER (default: this host at the entry's epoch 4; `none` for no toOwner at all)
  jq -n --arg w "$MW" --arg t "$MTW" --arg h "$MTH" --arg s "$1" --argjson a "${2:-1}" --argjson u "${3:-false}" --argjson k "${4:-null}" --arg o "${5:-}" \
    --arg ow "${MIG_OWNER:-$MIG_OWNED}" \
    '{run: [{template: "default", buildId: $h, worker: $t}], stop: [], starting: [],
      migrate: [{worker: $w, toWorker: $t, toBuild: $h, ownerEpoch: 4, graceSeconds: 30, since: 1000, attempt: $a, state: $s, undo: $u}
        + (if $k == null then {} else {keys: $k} end) + (if $o == "" then {} else {outcome: $o} end)
        + (if $s != "undoing" or $ow == "none" then {} else {toOwner: ($ow | fromjson)} end)]}' >"$TMP/state/wanted-answer"
}
mig_none() { jq -n --arg t "$MTW" --arg h "$MTH" '{run: [{template: "default", buildId: $h, worker: $t}], stop: [], starting: []}' >"$TMP/state/wanted-answer"; }
mig_setup() { # an old static worker (unshared, running) with two workspaces, one with an open lease; a running shared target
  rm -f "$TMP/state/active-"* "$TMP/state/ctl-"* "$TMP/state/state-"* "$TMP/state/result-"* "$TMP/state/status-"* "$TMP/state/nrestarts-"* \
    "$TMP/state/inv-"* "$TMP/state/release-"* "$TMP/state/mig-"* "$TMP/state/shared-status" "$TMP/state/exit-at-"* "$TMP/state/locked"* \
    "$TMP/srv/start-times" "$TMP/workers/"* "$TMP/manifest"
  rm -rf "$TMP/srv/migrate" "$TMP/srv/drain" "$TMP/srv/workspaces" "$DSH" "$SYS/sys/fs/cgroup/sbx.slice/sbx-$MW.slice" "$SYS/sys/fs/cgroup/sbx.slice/sbx-$MTW.slice"
  mkdir -p "$OLDR/.lease-state" "$NEWR/.lease-state" "$TMP/shared-state" "$TMP/srv/snapshots/mig-snap"
  echo '{"since":1}' >"$TMP/shared-state/armed"; : >"$TMP/shared-state/ok"
  printf '{"workspace_mb":2048}' >"$TMP/srv/snapshots/mig-snap/manifest.json"
  printf 'SANDBOX_ID=%s\nSANDBOX_TOKEN=%s\nSH_WORKSPACE_ROOT=%s\nSH_WORKSPACE_IDLE=216h\nSH_WORKSPACE_IMAGE_MB=2048\n' "$MW" "$(printf '0%.0s' {1..64})" "$OLDR" >"$TMP/workers/$MW.env"
  printf 'SANDBOX_ID=%s\nSH_WORKSPACE_ROOT=%s\nSH_WORKSPACE_SHARED=1\nSH_WORKSPACE_IDLE=216h\nSH_WORKSPACE_IMAGE_MB=2048\nSH_SNAPSHOT_DIR=%s\nSH_SNAPSHOT_IMAGE=mig-snap\n' \
    "$MTW" "$NEWR" "$TMP/srv/snapshots" >"$TMP/workers/$MTW.env"
  local k u
  for k in sbx-k1 sbx-k2; do mkdir "$OLDR/$k"; printf 'image of %s\n' "$k" >"$OLDR/$k/workspace.img"; done
  printf '{"mode":"lease","epoch":3,"known":true,"open":{"vm_id":"v9"}}\n' >"$OLDR/.lease-state/sbx-k2.json"
  printf 'boot\n' >"$OLDR/.lease-state/.boot"
  for u in "$MW" "$MTW"; do
    touch "$TMP/state/active-sbx-worker@$u.service"
    mkdir -p "$SYS/sys/fs/cgroup/sbx.slice/sbx-$u.slice/sbx-worker@$u.service"
    echo 'populated 0' >"$SYS/sys/fs/cgroup/sbx.slice/sbx-$u.slice/sbx-worker@$u.service/cgroup.events"
  done
  printf '{"builds":[]}' >"$TMP/state/claim-answer"
  mig_answer draining
}
MENV=(SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$DSH" SBX_MIGRATE_SCRIPT="$TMP/bin/mig-wrap")
mwo() { : >"$TMP/state/worker-reports"; rm -f "$TMP/state/ctl-calls"; : >"$MOCK_LOG"; env "${MENV[@]}" bash "$A" --wanted-only >"$TMP/out" 2>&1; }
monce() { : >"$TMP/state/worker-reports"; rm -f "$TMP/state/ctl-calls"; : >"$MOCK_LOG"; env "${MENV[@]}" bash "$A" --once >"$TMP/out" 2>&1; }
mrep() { jq -cs --arg w "$MW" 'map(select(.worker == $w))' "$TMP/state/worker-reports"; }
mevents() { jq -rs --arg w "$MW" 'map(select(.worker == $w) | .event) | join(" ")' "$TMP/state/worker-reports"; }
mstate() { cut -f3 "$TMP/srv/migrate/$MW.state" 2>/dev/null || true; }
in_old() { [[ "$(cat "$OLDR/$1/workspace.img" 2>/dev/null)" == "image of $1" && ! -e "$NEWR/$1" ]]; }
in_new() { [[ "$(cat "$NEWR/$1/workspace.img" 2>/dev/null)" == "image of $1" && ! -e "$OLDR/$1" ]]; }
# line_of PATTERN: the first MOCK_LOG line number matching (fixed string), 0 when none.
line_of() { grep -nF -- "$1" "$MOCK_LOG" | head -n 1 | cut -d: -f1 | grep . || echo 0; }
MDRAINED='{"state":"drained","leasesEnded":0,"leasesLeftOpen":1,"execsCut":0}'
MPOST="curl -fsS --max-time 5 --unix-socket /run/sbx/workers/$MW/control.sock -X POST -d {\"graceSeconds\":30} http://localhost/drain"

# 74. the inventory says migrate; a draining entry: the old worker is asked to drain (unshared, no
#     not_shared), said while it drains, never stopped; at drained it is stopped, disabled and its
#     stop checked, then migrate_drained with the attempt; a --wanted-only run moves no file.
mig_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$MW"
mwo || fail 'the migrate draining run failed'
jq -e '.limits.migrate == true' "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null || fail 'the inventory does not say migrate true'
# Without the move script, false (final review Minor 7): no control plane drains a worker it cannot move.
: >"$TMP/state/worker-reports"; : >"$MOCK_LOG"
env "${MENV[@]}" SBX_MIGRATE_SCRIPT="$TMP/no-such-script" bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'the run with no move script failed'
jq -e '.limits.migrate == false' "$TMP/state/POST_v1_hosts_host-1_inventory" >/dev/null || fail 'the inventory says migrate with no move script'
mig_setup
printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$MW"
mwo || fail 'the migrate draining run failed'
grep -qxF -- "$MPOST" "$MOCK_LOG" || fail "the old worker was not asked to drain: $(grep unix-socket "$MOCK_LOG" || true)"
grep -q "systemctl stop $MU" "$MOCK_LOG" && fail 'stopped an old worker still draining'
[[ "$(mrep)" == '[]' && "$(mstate)" == asked ]] || fail "a draining old worker: $(mrep) $(mstate)"
grep -q '"agent":"draining","worker":"sbx_mig_old".*"why":"migration"' "$TMP/out" || fail 'the draining line is not said'
[[ "$( { stat -c %a "$TMP/srv/migrate/$MW.state" 2>/dev/null || stat -f %Lp "$TMP/srv/migrate/$MW.state"; } )" == 600 ]] || fail 'the migration state is not 0600'
printf '%s' "$MDRAINED" >"$TMP/state/ctl-post-$MW"
mwo || fail 'the migrate drained run failed'
grep -q "systemctl stop $MU" "$MOCK_LOG" && grep -q "systemctl disable $MU" "$MOCK_LOG" || fail 'the drained old worker was not stopped and disabled'
grep -q "systemctl show -p ActiveState -p Result -p ExecMainStatus -p NRestarts -p InvocationID $MU" "$MOCK_LOG" || fail 'the stop was not checked'
[[ "$(mrep)" == "[{\"event\":\"migrate_drained\",\"worker\":\"$MW\",\"attempt\":1}]" && "$(mstate)" == stopped ]] || fail "the drained report: $(mrep) $(mstate)"
grep -q '^migrate-workspaces' "$MOCK_LOG" && fail 'a --wanted-only run moved files'
in_old sbx-k1 && in_old sbx-k2 || fail 'a --wanted-only run moved a workspace'
mwo || fail 'the stopped run failed'
[[ "$(mrep)" == '[]' ]] || fail "migrate_drained was sent twice: $(mrep)"
pass 'the inventory says migrate; the old worker is drained unshared, then stopped, disabled and checked, migrate_drained once with the attempt; no file moves in a --wanted-only run'

# 75. --once: the stop checked again, the move, then migrated {keys, openLeases}, the target never
#     restarted, a moved open lease or none (final review I1: it may serve other sandboxes); the
#     answer's done is acknowledged and the files stay.
monce || fail 'the move run failed'
in_new sbx-k1 && in_new sbx-k2 && [[ -f "$NEWR/.lease-state/sbx-k2.json" && -f "$OLDR/.lease-state/.boot" && ! -e "$NEWR/.lease-state/.boot" ]] ||
  fail "the workspaces did not move, or a marker did: $(ls -a "$OLDR" "$NEWR")"
grep -q "^migrate-workspaces --budget 1800 --journal $MJ $OLDR $NEWR sbx-k1 sbx-k2\$" "$MOCK_LOG" || fail "the move's arguments: $(grep migrate-workspaces "$MOCK_LOG")"
grep -qE "systemctl (restart|stop) $MTU" "$MOCK_LOG" && fail 'the target, which may serve other sandboxes, was restarted or stopped for a moved open lease'
[[ "$(mrep)" == "[{\"event\":\"migrated\",\"worker\":\"$MW\",\"attempt\":1,\"keys\":[\"sbx-k1\",\"sbx-k2\"],\"openLeases\":1}]" ]] || fail "the migrated report: $(mrep)"
[[ "$(mstate)" == migrated ]] || fail "the state after migrated: $(mstate)"
grep -q "systemctl start $MU" "$MOCK_LOG" && fail 'the old unit was started after a move'
mig_answer "done"
mwo || fail 'the done run failed'
[[ "$(mrep)" == "[{\"event\":\"migrate_ack\",\"worker\":\"$MW\",\"attempt\":1}]" && ! -e "$TMP/srv/migrate/$MW.state" && ! -e "$MJ" ]] || fail "the ack: $(mrep)"
in_new sbx-k1 && in_new sbx-k2 || fail 'the ack moved files'
grep -qE "systemctl (start|enable) $MU" "$MOCK_LOG" && fail 'the ack started or enabled the old unit'
mig_setup; rm -f "$OLDR/.lease-state/sbx-k2.json"; printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
monce || fail 'the no-lease migration failed'
grep -q "systemctl restart $MTU" "$MOCK_LOG" && fail 'restarted the target with no moved open lease'
jq -e '.[-1].event == "migrated" and .[-1].openLeases == 0' <<<"$(mrep)" >/dev/null || fail "the no-lease migrated: $(mrep)"
# The move runs before the run's builds (final review Minor 6): a build waits, not the migration.
mig_setup; printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
mwo || fail 'the drain before the build-order run failed'
monce || fail 'the build-order run failed'
(($(line_of "migrate-workspaces --budget") > 0 && $(line_of "migrate-workspaces --budget") < $(line_of "/v1/hosts/host-1/builds/claim"))) ||
  fail 'the move did not run before the build claim'
[[ "$(grep -c '^migrate-workspaces --budget' "$MOCK_LOG")" == 1 && "$(mevents)" == migrated ]] || fail "the move ran twice in one run: $(mrep)"
pass 'the --once run checks the stop again, moves every key and its state file (never a marker), reports migrated with the moved open leases and never restarts the target; done is acknowledged and the files stay; the move runs before the builds'

# 76. a /drain 404 (an older worker): migrate_failed worker_too_old, the unit untouched; a stop not
#     clean at the --once check (a process left): nothing moves, migrate_failed, the old unit enabled
#     and started again.
mig_setup
echo 404 >"$TMP/state/ctl-post-status-$MW"
mwo || fail 'the 404 run failed'
[[ "$(mrep)" == "[{\"event\":\"migrate_failed\",\"worker\":\"$MW\",\"attempt\":1,\"reason\":\"worker_too_old\"}]" ]] || fail "a 404: $(mrep)"
grep -qE "systemctl (stop|disable|enable|start) $MU" "$MOCK_LOG" && fail 'a worker too old to drain was touched'
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
mwo || fail 'the drained run before the cgroup check failed'
echo 'populated 1' >"$SYS/sys/fs/cgroup/sbx.slice/sbx-$MW.slice/sbx-worker@$MW.service/cgroup.events"
monce || fail 'the run with a process left failed'
grep -q '^migrate-workspaces --budget' "$MOCK_LOG" && fail 'moved files with a process left in the old cgroup'
in_old sbx-k1 && in_old sbx-k2 || fail 'a workspace moved with a process left'
[[ "$(mevents)" == migrate_failed ]] && jq -e '.[0].reason == "cgroup_left"' <<<"$(mrep)" >/dev/null || fail "a process left: $(mrep)"
grep -q "systemctl enable $MU" "$MOCK_LOG" && grep -q "systemctl start $MU" "$MOCK_LOG" || fail 'the old unit was not enabled and started again'
pass 'a /drain 404 is worker_too_old with the unit untouched; a stop that is not clean at the move is migrate_failed, nothing moved, the old unit enabled and started'

# 77. each precheck: migrate_failed with its reason, nothing moved, the old unit enabled and started.
for c in image_too_large idle_shorter vmm_differs no_root; do
  mig_setup
  case "$c" in
  image_too_large) printf '{"workspace_mb":1024}' >"$TMP/srv/snapshots/mig-snap/manifest.json" ;;
  idle_shorter) sed -i.bak 's/^SH_WORKSPACE_IDLE=216h$/SH_WORKSPACE_IDLE=24h/' "$TMP/workers/$MTW.env" ;;
  vmm_differs) printf 'SH_VMM=cloud-hypervisor\n' >>"$TMP/workers/$MW.env" ;;
  no_root) rm -rf "$NEWR" ;;
  esac
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
  monce || fail "the $c run failed"
  jq -e --arg c "$c" 'map(select(.event == "migrate_failed")) | length == 1 and .[0].reason == $c' <<<"$(mrep)" >/dev/null || fail "$c: $(mrep)"
  in_old sbx-k1 && in_old sbx-k2 && ! grep -q '^migrate-workspaces --budget' "$MOCK_LOG" || fail "$c moved a workspace"
  [[ "$(line_of "systemctl disable $MU")" -lt "$(line_of "systemctl enable $MU")" ]] && grep -q "systemctl start $MU" "$MOCK_LOG" ||
    fail "$c: the old unit was not enabled and started again"
done
# A larger image found than the setting says is refused too.
mig_setup
dd if=/dev/zero of="$OLDR/sbx-k1/workspace.img" bs=1 count=0 seek=$((3000 * 1048576)) 2>/dev/null
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
monce || fail 'the large-image run failed'
jq -e 'map(select(.event == "migrate_failed")) | .[0].reason == "image_too_large"' <<<"$(mrep)" >/dev/null || fail "a 3000 MiB image: $(mrep)"
pass 'each precheck (image_too_large by the setting or the largest image, idle_shorter, vmm_differs, no_root) is migrate_failed, nothing moved, the old unit enabled and started'

# 78. 409 stale (and the other move-back answers) on migrated: --back, and only then the old unit
#     enabled and started, migrate_failed with the reason; the files back.
for r in stale not_open host_silent; do
  mig_setup
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
  echo 409 >"$TMP/state/mig-status-migrated"; printf '{"error":"migration_refused","reason":"%s"}' "$r" >"$TMP/state/mig-answer-migrated"
  monce || fail "the $r run failed"
  in_old sbx-k1 && in_old sbx-k2 && [[ -f "$OLDR/.lease-state/sbx-k2.json" ]] || fail "$r: the files are not back"
  b="$(line_of "migrate-workspaces --budget 1800 --back")" st="$(line_of "systemctl start $MU")"
  ((b > 0 && st > b)) || fail "$r: the old unit was not started after the files were back (back at $b, start at $st)"
  [[ "$(mevents)" == 'migrate_drained migrated migrate_failed' ]] && jq -e --arg r "$r" '.[2].reason == $r' <<<"$(mrep)" >/dev/null || fail "$r: $(mrep)"
  [[ ! -e "$TMP/srv/migrate/$MW.state" ]] || fail "$r: the state outlived the rollback"
done
pass 'migrated refused stale, not_open or host_silent: the keys back, then the old unit enabled and started, migrate_failed with the reason'

# 79. the entry leaves mid-move (a cancel): the moved keys back, the old unit started. Left after
#     migrated was sent (no answer): never rolled back, migrated sent again, its 200 keeps the files.
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
MOCK_MIG_BUDGET0=1 monce || fail 'the one-key run failed'
[[ "$(mstate)" == moving ]] && { in_new sbx-k1 || in_new sbx-k2; } && { in_old sbx-k1 || in_old sbx-k2; } || fail "not part way: $(mstate)"
mig_none
monce || fail 'the cancelled run failed'
in_old sbx-k1 && in_old sbx-k2 || fail 'a cancel mid-move did not move the keys back'
grep -q "systemctl start $MU" "$MOCK_LOG" && [[ ! -e "$TMP/srv/migrate/$MW.state" ]] || fail 'a cancel mid-move did not start the old unit'
grep -q '"event":"migrated"' "$TMP/state/worker-reports" && fail 'a cancelled move was reported migrated'
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 000 >"$TMP/state/mig-status-migrated"
monce || fail 'the unanswered migrated run failed'
[[ "$(mstate)" == sent ]] && in_new sbx-k1 || fail "an unanswered migrated: $(mstate)"
mig_none
monce || fail 'the run after the entry left failed'
grep -q -- '--back' "$MOCK_LOG" && fail 'rolled back after migrated was sent'
[[ "$(mevents)" == migrated ]] && in_new sbx-k1 && in_new sbx-k2 || fail "migrated was not sent again: $(mrep)"
rm -f "$TMP/state/mig-status-migrated"
monce || fail 'the answered re-send failed'
[[ "$(mstate)" == migrated ]] && in_new sbx-k1 && ! grep -q -- '--back' "$MOCK_LOG" || fail "a 200 to the re-send did not keep the files: $(mstate)"
pass 'an entry that leaves mid-move rolls the moved keys back and starts the old unit; one that leaves after migrated was sent never rolls back: migrated again, the 200 keeps the files'

# 80. undo: the target drained through the drain path (out of the start loop meanwhile), exactly the
#     listed keys back, migrated {undo}, then the old unit enabled and started; undone acknowledged,
#     the target started again by the start loop.
mig_setup
for k in sbx-k1 sbx-k2; do mv "$OLDR/$k" "$NEWR/$k"; done
mv "$OLDR/.lease-state/sbx-k2.json" "$NEWR/.lease-state/sbx-k2.json"
mkdir "$NEWR/sbx-k3" # a sandbox made on the replica since
rm -f "$TMP/state/active-$MU"
mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MTW"
mwo || fail 'the undo drain run failed'
grep -qF "unix-socket /run/sbx/workers/$MTW/control.sock -X POST -d {\"graceSeconds\":30}" "$MOCK_LOG" && grep -q "systemctl stop $MTU" "$MOCK_LOG" ||
  fail 'the target was not drained and stopped'
[[ "$(mrep)" == "[{\"event\":\"migrate_drained\",\"worker\":\"$MW\",\"attempt\":2,\"undo\":true}]" ]] || fail "the undo's drained: $(mrep)"
grep -q "systemctl start $MTU" "$MOCK_LOG" && fail 'the start loop started the target during the undo'
grep -q "systemctl disable $MTU" "$MOCK_LOG" && fail 'the undo disabled the target'
mwo || fail 'the second undo run failed'
grep -q "systemctl start $MTU" "$MOCK_LOG" && fail 'the start loop started the stopped target during the undo'
monce || fail 'the undo move run failed'
in_old sbx-k1 && in_old sbx-k2 && [[ -f "$OLDR/.lease-state/sbx-k2.json" && -d "$NEWR/sbx-k3" && ! -e "$OLDR/sbx-k3" ]] ||
  fail "the undo did not move exactly the listed keys: $(ls "$OLDR" "$NEWR")"
grep -q "^migrate-workspaces --budget 60 --back --journal $MJ $OLDR $NEWR sbx-k1 sbx-k2\$" "$MOCK_LOG" || fail "the undo's move, within 60 s: $(grep migrate-workspaces "$MOCK_LOG")"
[[ "$(mevents)" == migrated ]] && jq -e '.[0].undo == true and .[0].attempt == 2' <<<"$(mrep)" >/dev/null || fail "the undo's migrated: $(mrep)"
grep -q "systemctl enable $MU" "$MOCK_LOG" && grep -q "systemctl start $MU" "$MOCK_LOG" || fail 'the undo did not enable and start the old unit'
grep -q "systemctl start $MTU" "$MOCK_LOG" && fail 'the target started in the undo run'
mig_answer undone 2 true
mwo || fail 'the undone run failed'
[[ "$(mevents)" == migrate_ack ]] && [[ ! -e "$TMP/srv/migrate/$MW.state" ]] || fail "undone was not acknowledged: $(mrep)"
grep -q "systemctl start $MTU" "$MOCK_LOG" || fail 'the target was not started again after the undo'
pass 'an undo drains the target (held out of the start loop), moves exactly the listed keys back, reports migrated {undo}, then starts the old unit; undone is acknowledged and the target starts again'

# 81. undo_ended (an undo that ended part way): the keys put back into the target's root, the old unit
#     kept stopped and disabled, then migrate_ack; a refused undo report rolls forward too.
mig_setup
mv "$OLDR/sbx-k2" "$NEWR/sbx-k2"; mv "$OLDR/.lease-state/sbx-k2.json" "$NEWR/.lease-state/sbx-k2.json" # k1 came back, k2 did not
date +%s >"$NEWR/.moved-sbx-k1" # as --back left it
rm -f "$TMP/state/active-$MU" "$TMP/state/active-$MTU"
mig_answer "done" 2 true '["sbx-k1","sbx-k2"]' undo_ended
monce || fail 'the roll-forward run failed'
in_new sbx-k1 && in_new sbx-k2 && [[ ! -e "$NEWR/.moved-sbx-k1" ]] || fail 'undo_ended was not rolled forward, its mark dropped'
grep -q "systemctl start $MU" "$MOCK_LOG" && fail 'the roll-forward started the old unit'
grep -q "systemctl start $MTU" "$MOCK_LOG" && fail 'the target started before the ack'
[[ "$(mstate)" == fwd_done && "$(mevents)" == '' ]] || fail "acknowledged before the roll-forward was done: $(mstate) $(mrep)"
mwo || fail 'the ack run failed'
[[ "$(mevents)" == migrate_ack ]] && jq -e '.[0].undo == true and .[0].attempt == 2' <<<"$(mrep)" >/dev/null || fail "undo_ended's ack: $(mrep)"
grep -q "systemctl start $MTU" "$MOCK_LOG" || fail 'the target was not started after the ack'
mig_setup
for k in sbx-k1 sbx-k2; do mv "$OLDR/$k" "$NEWR/$k"; done
rm -f "$TMP/state/active-$MU"
mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MTW"
echo 409 >"$TMP/state/mig-status-migrated"; printf '{"error":"migration_refused","reason":"stale"}' >"$TMP/state/mig-answer-migrated"
monce || fail 'the refused undo run failed'
in_new sbx-k1 && in_new sbx-k2 && [[ "$(mstate)" == fwd_done ]] || fail "a refused undo was not rolled forward: $(mstate)"
grep -q "systemctl start $MU" "$MOCK_LOG" && fail 'a refused undo started the old unit'
pass 'undo_ended is rolled forward (the old unit kept stopped), then acknowledged; a refused undo report rolls forward too'

# 83. superseded (review M1): the answer read again. A newer attempt to the same target is taken
#     over, the files kept: its own drain (the old unit already stopped), the keys merged, migrated
#     with the newer attempt and every key; no newer entry (it failed too) moves the keys back; an
#     answer still listing this attempt sends migrated again.
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 409 >"$TMP/state/mig-status-migrated"; printf '{"error":"migration_refused","reason":"superseded"}' >"$TMP/state/mig-answer-migrated"
mig_answer draining 2; mv "$TMP/state/wanted-answer" "$TMP/state/wanted-next"; mig_answer draining 1
monce || fail 'the superseded run failed'
grep -q -- '--back' "$MOCK_LOG" && fail 'superseded by a newer attempt to the same target moved the keys back'
in_new sbx-k1 && in_new sbx-k2 || fail 'superseded: the files did not stay in the target root'
[[ "$(cut -f1-3 "$TMP/srv/migrate/$MW.state")" == "2	0	-" && -s "$TMP/srv/migrate/$MW.keys" && -s "$MJ" ]] || fail "superseded: not taken over: $(cat "$TMP/srv/migrate/$MW.state")"
grep -q "systemctl start $MU" "$MOCK_LOG" && fail 'superseded: the old unit was started'
rm -f "$TMP/state/mig-status-migrated" "$TMP/state/mig-answer-migrated"
mwo || fail 'the adopted drain run failed'
[[ "$(mevents)" == migrate_drained ]] && jq -e '.[0].attempt == 2' <<<"$(mrep)" >/dev/null || fail "the adopted attempt's drain: $(mrep)"
monce || fail 'the adopted move run failed'
[[ "$(mrep)" == "[{\"event\":\"migrated\",\"worker\":\"$MW\",\"attempt\":2,\"keys\":[\"sbx-k1\",\"sbx-k2\"],\"openLeases\":1}]" ]] || fail "the adopted migrated: $(mrep)"
grep -q -- '--back' "$MOCK_LOG" && fail 'the adopted move moved keys back'
# No newer entry: back.
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 409 >"$TMP/state/mig-status-migrated"; printf '{"error":"migration_refused","reason":"superseded"}' >"$TMP/state/mig-answer-migrated"
mig_none; mv "$TMP/state/wanted-answer" "$TMP/state/wanted-next"; mig_answer draining 1
monce || fail 'the superseded-and-gone run failed'
in_old sbx-k1 && in_old sbx-k2 && (($(line_of -- "--back") < $(line_of "systemctl start $MU"))) || fail 'superseded with no newer entry did not move the keys back before the start'
jq -e 'map(select(.event == "migrate_failed")) | .[0].reason == "superseded"' <<<"$(mrep)" >/dev/null || fail "superseded, gone: $(mrep)"
# Still this attempt (a stale read): sent again, nothing moved.
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 409 >"$TMP/state/mig-status-migrated"; printf '{"error":"migration_refused","reason":"superseded"}' >"$TMP/state/mig-answer-migrated"
monce || fail 'the stale superseded run failed'
[[ "$(mstate)" == sent ]] && in_new sbx-k1 && ! grep -q -- '--back' "$MOCK_LOG" || fail "a stale superseded read: $(mstate)"
pass 'superseded: a newer attempt to the same target is taken over with the files kept and runs to migrated with every key; none listed moves the keys back first; a stale read sends migrated again'

# 89. an attempt taken over (superseded) that ends before its own move (final review C1): the keys
#     the earlier attempt moved are moved back before the old unit starts, and migrate_failed comes
#     after them, whether the newer attempt is cancelled (its entry leaves), fails a precheck
#     (idle_shorter) or finds its stop not clean (a process left in the old cgroup).
mig_adopted() { # the probes' state: attempt 1 moved both keys, its migrated superseded by attempt 2 (same target), taken over
  mig_setup
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
  echo 409 >"$TMP/state/mig-status-migrated"; printf '{"error":"migration_refused","reason":"superseded"}' >"$TMP/state/mig-answer-migrated"
  mig_answer draining 2; mv "$TMP/state/wanted-answer" "$TMP/state/wanted-next"; mig_answer draining 1
  monce || fail 'the superseded run before the take-over failed'
  [[ "$(cut -f1-3 "$TMP/srv/migrate/$MW.state")" == "2	0	-" ]] && in_new sbx-k1 && in_new sbx-k2 || fail "not taken over: $(cat "$TMP/srv/migrate/$MW.state")"
  rm -f "$TMP/state/mig-status-migrated" "$TMP/state/mig-answer-migrated"
}
fail_ends_entry() { # the control plane drops the entry at the migrate_failed, as it does
  jq -n --arg t "$MTW" --arg h "$MTH" '{run: [{template: "default", buildId: $h, worker: $t}], stop: [], starting: []}' >"$TMP/state/wanted-failed"
}
back_then_start() { # back_then_start REASON: both keys back, --back before the old unit's start, then migrate_failed REASON, the files gone
  in_old sbx-k1 && in_old sbx-k2 && [[ -f "$OLDR/.lease-state/sbx-k2.json" ]] || fail "$1: the keys are not back: $(ls "$OLDR" "$NEWR")"
  local b st
  b="$(line_of -- "--back --journal $MJ")" st="$(line_of "systemctl start $MU")"
  ((b > 0 && st > b)) || fail "$1: the old unit was not started after the keys were back (back at $b, start at $st)"
  jq -e --arg r "$1" 'map(select(.event == "migrate_failed")) | length == 1 and .[0].attempt == 2 and .[0].reason == $r' <<<"$(mrep)" >/dev/null || fail "$1: $(mrep)"
  [[ ! -e "$TMP/srv/migrate/$MW.state" && ! -e "$MJ" && ! -e "$TMP/srv/migrate/$MW.keys" ]] || fail "$1: the migration files outlived the rollback"
}
# A cancel: the entry leaves before the taken-over attempt moved anything.
mig_adopted
mig_none
mwo || fail 'the cancel run failed'
grep -q "systemctl start $MU" "$MOCK_LOG" && fail 'a cancel of a taken-over attempt started the old unit with keys in the target root'
grep -q '"event":"migrate_failed"' "$TMP/state/worker-reports" && fail 'a cancel of a taken-over attempt said migrate_failed before the keys were back'
[[ "$(mstate)" == back ]] || fail "the cancel was not marked for the move back: $(mstate)"
fail_ends_entry
monce || fail 'the move back after the cancel failed'
back_then_start entry_left
# A precheck that fails at the taken-over attempt's move.
mig_adopted
mwo || fail 'the taken-over drain run failed'
[[ "$(mstate)" == stopped ]] || fail "the taken-over attempt did not reach stopped: $(mstate)"
sed -i.bak 's/^SH_WORKSPACE_IDLE=216h$/SH_WORKSPACE_IDLE=24h/' "$TMP/workers/$MTW.env"
fail_ends_entry
monce || fail 'the idle_shorter run failed'
back_then_start idle_shorter
# A stop that is not clean at the taken-over attempt's move.
mig_adopted
mwo || fail 'the taken-over drain run failed'
echo 'populated 1' >"$SYS/sys/fs/cgroup/sbx.slice/sbx-$MW.slice/sbx-worker@$MW.service/cgroup.events"
monce || fail 'the cgroup_left run failed'
grep -q "systemctl start $MU" "$MOCK_LOG" && fail 'a process left: the old unit was started with keys in the target root'
grep -q -- '--back' "$MOCK_LOG" && fail 'a process left in the old cgroup: keys moved back while it may run'
[[ "$(mstate)" == back ]] || fail "a process left: not marked for the move back: $(mstate)"
echo 'populated 0' >"$SYS/sys/fs/cgroup/sbx.slice/sbx-$MW.slice/sbx-worker@$MW.service/cgroup.events"
fail_ends_entry
monce || fail 'the move back once the cgroup is empty failed'
back_then_start cgroup_left
# Its own drain finds a process left (the old unit already stopped by the earlier attempt).
mig_adopted
echo 'populated 1' >"$SYS/sys/fs/cgroup/sbx.slice/sbx-$MW.slice/sbx-worker@$MW.service/cgroup.events"
mwo || fail 'the taken-over drain with a process left failed'
grep -q "systemctl start $MU" "$MOCK_LOG" && fail 'a drain with a process left started the old unit with keys in the target root'
[[ "$(mstate)" == back && "$(mevents)" == '' ]] || fail "a drain with a process left: $(mstate) $(mrep)"
echo 'populated 0' >"$SYS/sys/fs/cgroup/sbx.slice/sbx-$MW.slice/sbx-worker@$MW.service/cgroup.events"
fail_ends_entry
monce || fail 'the move back after the drain failed'
back_then_start cgroup_left
pass 'a taken-over attempt that ends before its own move (a cancel, a failed precheck, a stop not clean, its own drain failing) moves the earlier attempt'"'"'s keys back, then starts the old unit, then says migrate_failed'

# 90. an undo moves keys out of the target's root only while the answer's toOwner names this host
#     at the entry's ownerEpoch (final review I3). Another host's from the start: the target is not
#     drained, nothing moves, migrate_failed {undo} stale; the undo_ended roll-forward then finds
#     nothing to put back. Taken over mid-undo: the keys already back stay marked, no other key
#     leaves, migrate_failed stale; the roll-forward puts back only the marked key, drops its mark,
#     and never stops the target. Not known (no toOwner): the undo waits. A key in the old root
#     with no mark and no move back in the journal is left there, named.
undo_setup() { # both keys in the replica's root, as a done migration left them; the undo listed
  mig_setup
  for k in sbx-k1 sbx-k2; do mv "$OLDR/$k" "$NEWR/$k"; done
  mv "$OLDR/.lease-state/sbx-k2.json" "$NEWR/.lease-state/sbx-k2.json"
  rm -f "$TMP/state/active-$MU"
  printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MTW"
  mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
}
undo_setup
MIG_OWNER='{"host":"host-2","epoch":5}' mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
mwo || fail 'the run with the target owned elsewhere failed'
grep -qF "unix-socket /run/sbx/workers/$MTW/control.sock -X POST" "$MOCK_LOG" && fail 'a target another host owns was drained here'
jq -e 'map(select(.event == "migrate_failed")) | length == 1 and .[0].undo == true and .[0].reason == "stale"' <<<"$(mrep)" >/dev/null || fail "owned elsewhere: $(mrep)"
grep -q 'names host-2 at epoch 5, not this host at 4' "$TMP/out" || fail 'the refusal does not name the owner'
monce || fail 'the --once run with the target owned elsewhere failed'
grep -q -- '--back' "$MOCK_LOG" && fail 'keys left a root another host serves'
in_new sbx-k1 && in_new sbx-k2 || fail 'owned elsewhere: a key moved'
mig_answer "done" 2 true '["sbx-k1","sbx-k2"]' undo_ended
monce || fail 'the roll-forward after a refused undo failed'
# Its file step runs before the run's activation (its state file was there), which acknowledges it.
[[ "$(mevents)" == migrate_ack && ! -e "$TMP/srv/migrate/$MW.state" ]] && in_new sbx-k1 && in_new sbx-k2 && ! grep -q '^migrate-workspaces' "$MOCK_LOG" ||
  fail "the roll-forward with nothing back: $(mstate) $(mrep)"
# This host again, at another epoch (moved away and back since the undo began): stale too.
undo_setup
MIG_OWNER='{"host":"host-1","epoch":6}' mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
mwo || fail 'the run with the target at another epoch failed'
jq -e 'map(select(.event == "migrate_failed")) | .[0].reason == "stale"' <<<"$(mrep)" >/dev/null || fail "another epoch: $(mrep)"
grep -qF "unix-socket /run/sbx/workers/$MTW/control.sock -X POST" "$MOCK_LOG" && fail 'a target at another epoch was drained'
# Taken over mid-undo: one key back (a budget of one key a run), then the owner changes.
undo_setup
mwo || fail 'the undo drain run failed'
mkdir -p "$TMP/tbin"
printf '#!/usr/bin/env bash\nprintf "timeout %%s\\n" "$*" >>"$MOCK_LOG"\nshift 3\nexec "$@"\n' >"$TMP/tbin/timeout"; chmod +x "$TMP/tbin/timeout"
PATH="$TMP/tbin:$PATH" MOCK_MIG_BUDGET0=1 monce || fail 'the one-key undo run failed'
[[ "$(mstate)" == moving ]] && in_old sbx-k1 && [[ -f "$NEWR/.moved-sbx-k1" ]] && in_new sbx-k2 || fail "not part way back: $(mstate) $(ls -a "$OLDR" "$NEWR")"
# The undo's --back runs within 60 s, not the forward move's 1800 (final re-review R1): its budget
# spent (0 here), the run stops after the key it began, and the next one reads toOwner again first.
grep -q "^migrate-workspaces --budget 60 --back --journal $MJ $OLDR $NEWR sbx-k1 sbx-k2\$" "$MOCK_LOG" ||
  fail "the undo's --back did not run within 60 s: $(grep migrate-workspaces "$MOCK_LOG")"
# ...but the timeout kill is what is left of the unit's bound, never the 60 s budget: a key longer
# than the budget to copy is killed nowhere short of the unit's bound, so it can finish (PR #1457 review).
tk="$(sed -n "s|^timeout -k 30 \([0-9]*\) $TMP/bin/mig-wrap --budget 60 --back .*|\1|p" "$MOCK_LOG")"
[[ "$tk" =~ ^[0-9]+$ ]] && ((tk > 7000 && tk <= 7050)) || fail "the undo's --back is killed at '$tk' s, not at the unit's bound: $(grep -E '^timeout' "$MOCK_LOG")"
MIG_OWNER='{"host":"host-2","epoch":5}' mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
monce || fail 'the run after the takeover failed'
grep -q -- '--back' "$MOCK_LOG" && fail 'a key left the root after another host took it over'
in_old sbx-k1 && in_new sbx-k2 && [[ -f "$NEWR/.moved-sbx-k1" ]] || fail 'the takeover moved a key, or dropped a mark'
jq -e 'map(select(.event == "migrate_failed")) | .[0].reason == "stale"' <<<"$(mrep)" >/dev/null || fail "the takeover's report: $(mrep)"
touch "$TMP/state/active-$MTU" # another unit of that root may run: never stopped
mig_answer "done" 2 true '["sbx-k1","sbx-k2"]' undo_ended
monce || fail 'the roll-forward after the takeover failed'
grep -q "^migrate-workspaces --budget 60 --journal $MJ $OLDR $NEWR sbx-k1\$" "$MOCK_LOG" || fail "the roll-forward did not put back only the marked key, within the undo's 60 s: $(grep migrate-workspaces "$MOCK_LOG")"
in_new sbx-k1 && in_new sbx-k2 && [[ ! -e "$NEWR/.moved-sbx-k1" ]] || fail 'the marked key is not back in place, or its mark stayed'
grep -qE "systemctl (stop|restart) $MTU" "$MOCK_LOG" && fail 'the roll-forward stopped the target'
[[ "$(mevents)" == migrate_ack && ! -e "$TMP/srv/migrate/$MW.state" ]] || fail "the roll-forward did not finish and get acknowledged: $(mstate) $(mrep)"
# Not known: waits.
undo_setup
MIG_OWNER=none mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
mwo || fail 'the run with no toOwner failed'
monce || fail 'the --once run with no toOwner failed'
grep -qF "unix-socket /run/sbx/workers/$MTW/control.sock -X POST" "$MOCK_LOG" && fail 'drained the target with its owner not known'
grep -q -- '--back' "$MOCK_LOG" && fail 'moved keys with the owner not known'
[[ "$(mevents)" == '' ]] && grep -q '"agent":"migrate_waiting"' "$TMP/out" || fail "no toOwner: $(mrep)"
# A key in the old root with no mark and no journal step: left, named.
mig_setup
mv "$OLDR/sbx-k2" "$NEWR/sbx-k2"; mv "$OLDR/.lease-state/sbx-k2.json" "$NEWR/.lease-state/sbx-k2.json"
rm -f "$TMP/state/active-$MU"
mig_answer "done" 2 true '["sbx-k1","sbx-k2"]' undo_ended
monce || fail 'the roll-forward with an unmarked key failed'
in_old sbx-k1 && in_new sbx-k2 && grep -q 'left there, for the operator to check: sbx-k1' "$TMP/out" || fail 'an unmarked key in the old root was moved, or not named'
[[ "$(mstate)" == fwd_done ]] || fail "the roll-forward with an unmarked key: $(mstate)"
# Abandoned while the host was away (final review I4: the entry is gone, the records name the
# replica): the host back, the marked key goes back into the replica's root, then the files go.
undo_setup
mwo || fail 'the undo drain run before the abandon failed'
MOCK_MIG_BUDGET0=1 monce || fail 'the one-key undo run before the abandon failed'
in_old sbx-k1 && [[ -f "$NEWR/.moved-sbx-k1" ]] || fail 'not part way back before the abandon'
mig_none
monce || fail 'the run after the abandon failed'
in_new sbx-k1 && in_new sbx-k2 && [[ ! -e "$NEWR/.moved-sbx-k1" ]] || fail 'an abandoned undo was not rolled forward when its host came back'
grep -q -- '--back' "$MOCK_LOG" && fail 'an abandoned undo moved keys out'
mwo || fail 'the run after the abandoned roll-forward failed'
[[ ! -e "$TMP/srv/migrate/$MW.state" ]] || fail "the abandoned undo's files outlived its roll-forward: $(mstate)"
pass 'an undo moves keys out only while toOwner names this host at its epoch (another owner: migrate_failed stale, keys left forward; unknown: it waits); the roll-forward puts back only marked (or journaled) keys, drops each mark once in place, and never stops the target'

# 84. a lost 200 to migrated, then an undo (review M1): the undo's entry is taken over at once and
#     saved, even while its drain waits behind a closed gate; no forward migrated is sent again and
#     nothing moves back until the undo's own flow does.
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 000 >"$TMP/state/mig-status-migrated"
monce || fail 'the lost-200 run failed'
[[ "$(mstate)" == sent ]] || fail "the lost 200: $(mstate)"
rm -f "$TMP/state/mig-status-migrated"
mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
printf '{"state":"closed","since":5,"reason":"cut"}\n' >"$TMP/state/shared-status"
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MTW"
mwo || fail 'the undo behind the gate run failed'
[[ "$(cut -f1-3 "$TMP/srv/migrate/$MW.state")" == "2	1	-" ]] || fail "the undo was not taken over at once: $(cat "$TMP/srv/migrate/$MW.state")"
grep -qF "unix-socket /run/sbx/workers/$MTW/control.sock -X POST" "$MOCK_LOG" && fail 'the target was asked to drain behind a closed gate'
monce || fail 'the --once run behind the gate failed'
grep -q '"event":"migrated"' "$TMP/state/worker-reports" && fail 'the forward migrated was sent again during the undo'
grep -q -- '--back' "$MOCK_LOG" && fail 'keys moved back behind a closed gate'
in_new sbx-k1 && in_new sbx-k2 || fail 'the files moved during the held undo'
rm -f "$TMP/state/shared-status"
mwo || fail 'the undo drain run failed'
monce || fail 'the undo move run failed'
in_old sbx-k1 && in_old sbx-k2 && jq -e 'map(select(.event == "migrated")) | .[0].undo == true and .[0].attempt == 2' <<<"$(mrep)" >/dev/null ||
  fail "the undo after a lost 200: $(mrep)"
pass 'a lost 200 then an undo: the undo is taken over and saved at once (its drain held by the gate), no forward migrated again, nothing moved until its own flow'

# 85. migrate_failed after a rollback is kept until answered (review S3); a 400 to migrated is sent
#     again at most MIG_BAD_MAX times, then the keys back and migrate_failed (N3); a restore leaves a
#     running worker alone unless it says its close began (N4).
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 409 >"$TMP/state/mig-status-migrated"; printf '{"error":"migration_refused","reason":"stale"}' >"$TMP/state/mig-answer-migrated"
echo 000 >"$TMP/state/mig-status-migrate_failed"
monce || fail 'the unanswered migrate_failed run failed'
in_old sbx-k1 && [[ "$(mstate)" == failed:stale ]] || fail "an unanswered migrate_failed after the rollback: $(mstate)"
rm -f "$TMP/state/mig-status-migrate_failed"; mig_none
mwo || fail 'the migrate_failed resend run failed'
[[ "$(mevents)" == migrate_failed && ! -e "$TMP/srv/migrate/$MW.state" ]] && jq -e '.[0].reason == "stale"' <<<"$(mrep)" >/dev/null || fail "migrate_failed was not sent again: $(mrep)"
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 400 >"$TMP/state/mig-status-migrated"; printf '{"error":"bad_request"}' >"$TMP/state/mig-answer-migrated"
for i in 1 2 3 4; do
  monce || fail "the 400 run $i failed"
  [[ "$(mstate)" == sent ]] && in_new sbx-k1 || fail "400 number $i: $(mstate)"
done
monce || fail 'the fifth 400 run failed'
in_old sbx-k1 && in_old sbx-k2 && jq -e 'map(select(.event == "migrate_failed")) | .[0].reason == "migrated_refused"' <<<"$(mrep)" >/dev/null || fail "the fifth 400: $(mrep)"
mig_setup
printf '{"state":"weird"}' >"$TMP/state/ctl-post-$MW"
mwo || fail 'the no-answer run failed'
jq -e '.[0].reason == "no_answer"' <<<"$(mrep)" >/dev/null || fail "no answer: $(mrep)"
grep -qE "systemctl (stop|start) $MU" "$MOCK_LOG" && fail 'a restore restarted a running worker that never began to close'
mig_setup
printf '{"state":"weird"}' >"$TMP/state/ctl-post-$MW"; printf '{"undone":false,"state":"drained"}' >"$TMP/state/ctl-delete-$MW"
mwo || fail 'the closed no-answer run failed'
grep -q "systemctl stop $MU" "$MOCK_LOG" && grep -q "systemctl start $MU" "$MOCK_LOG" || fail 'a restore did not restart a worker whose close began'
pass 'a rollback keeps failed:<reason> until migrate_failed is taken; a 400 to migrated is sent again 4 times, then the keys back and migrate_failed; a restore restarts a running worker only once its close began'

# 86. the review's surviving mutations: the stop re-checked by InvocationID at the move; an undo's old
#     unit checked stopped; undone restores a stopped old unit; a roll-forward never stops a running
#     target (final review I1, I3: its marks hold the keys); a 503 to migrated sends it again; an
#     undo's target drain is held by the gate.
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
mwo || fail 'the drained run before the restart failed'
echo inv-other >"$TMP/state/inv-$MU"
monce || fail 'the run after a restart behind the agent failed'
! grep -q '^migrate-workspaces --budget' "$MOCK_LOG" && in_old sbx-k1 && jq -e '.[0].reason == "unit_failed: restarted"' <<<"$(mrep)" >/dev/null ||
  fail "a stop not of the stopped invocation: $(mrep)"
mig_setup
for k in sbx-k1 sbx-k2; do mv "$OLDR/$k" "$NEWR/$k"; done
mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MTW"
mwo || fail 'the undo drain run before the old start failed'
monce || fail 'the undo run with the old unit running failed'
in_new sbx-k1 && ! grep -q -- '--back' "$MOCK_LOG" && jq -e 'map(select(.event == "migrate_failed")) | .[0].undo == true and (.[0].reason | startswith("old unit_failed"))' <<<"$(mrep)" >/dev/null ||
  fail "an undo with the old unit running: $(mrep)"
mig_setup
rm -f "$TMP/state/active-$MU"
mig_answer undone 2 true
mwo || fail 'the undone run with the old unit stopped failed'
grep -q "systemctl enable $MU" "$MOCK_LOG" && (($(line_of "systemctl start $MU") > 0 && $(line_of "systemctl start $MU") < $(line_of "/workers/report"))) ||
  fail 'undone did not start the stopped old unit before the ack'
mig_setup
mv "$OLDR/sbx-k2" "$NEWR/sbx-k2"; mv "$OLDR/.lease-state/sbx-k2.json" "$NEWR/.lease-state/sbx-k2.json"
date +%s >"$NEWR/.moved-sbx-k1"
rm -f "$TMP/state/active-$MU"
mig_answer "done" 2 true '["sbx-k1","sbx-k2"]' undo_ended
monce || fail 'the roll-forward with the target running failed'
! grep -qE "systemctl (stop|restart) $MTU" "$MOCK_LOG" && in_new sbx-k1 ||
  fail 'a roll-forward stopped a running target (its marks refuse the keys until they are in place: final review I1, I3)'
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
echo 503 >"$TMP/state/mig-status-migrated"
monce || fail 'the 503 run failed'
[[ "$(mstate)" == sent ]] && in_new sbx-k1 && ! grep -q -- '--back' "$MOCK_LOG" || fail "a 503 to migrated: $(mstate)"
mig_setup
for k in sbx-k1 sbx-k2; do mv "$OLDR/$k" "$NEWR/$k"; done
rm -f "$TMP/state/active-$MU"
mig_answer undoing 2 true '["sbx-k1","sbx-k2"]'
printf '{"state":"recovering","since":5,"reason":"cut"}\n' >"$TMP/state/shared-status"
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MTW"
mwo || fail 'the undo behind a closed gate failed'
! grep -qF "unix-socket /run/sbx/workers/$MTW/control.sock" "$MOCK_LOG" || fail 'the target was asked to drain behind a closed gate'
rm -f "$TMP/state/shared-status"
pass 'the move re-checks the InvocationID; an undo checks the old unit stopped; undone starts a stopped old unit; a roll-forward leaves a running target running; a 503 sends migrated again; an undo drain waits for the gate'

# 88. the --once run drops expired moved marks (review S1) in each shared worker's root: one older
#     than 3720 s by its content (or, malformed, by its mtime) goes, a younger one stays; none behind a
#     closed gate.
mig_setup
printf '%s\n' 1999990000 >"$NEWR/.moved-sbx-old"; printf '%s\n' 1999999000 >"$NEWR/.moved-sbx-young"
printf 'junk\n' >"$NEWR/.moved-sbx-junk"; touch -t 200001010000 "$NEWR/.moved-sbx-junk"
mig_none
printf '{"state":"closed","since":5,"reason":"cut"}\n' >"$TMP/state/shared-status"
MOCK_NOW=2000000000 monce || fail 'the closed-gate sweep run failed'
[[ -f "$NEWR/.moved-sbx-old" ]] || fail 'a mark was dropped behind a closed gate'
rm -f "$TMP/state/shared-status"
MOCK_NOW=2000000000 monce || fail 'the sweep run failed'
[[ ! -e "$NEWR/.moved-sbx-old" && ! -e "$NEWR/.moved-sbx-junk" && -f "$NEWR/.moved-sbx-young" ]] || fail "the sweep: $(ls -a "$NEWR")"
grep -q '"agent":"moved_marks_dropped","count":2' "$TMP/out" || fail 'the sweep is not said'
pass 'the --once run drops a moved mark older than 3720 s (by its time, or its mtime) in a shared worker'"'"'s root, keeps a younger one, and reads nothing behind a closed gate'

# 82. the budget and the --once bound: SBX_AGENT_MIGRATE_BUDGET_S (60-7200) is the move's --budget,
#     under timeout when the host has it; the unit's TimeoutStartSec is the bound the agent assumes;
#     a held migration lock skips the step.
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
mkdir -p "$TMP/tbin"
printf '#!/usr/bin/env bash\nprintf "timeout %%s\\n" "$*" >>"$MOCK_LOG"\nshift 3\nexec "$@"\n' >"$TMP/tbin/timeout"; chmod +x "$TMP/tbin/timeout"
: >"$TMP/state/worker-reports"; : >"$MOCK_LOG"
PATH="$TMP/tbin:$PATH" SBX_AGENT_MIGRATE_BUDGET_S=120 env "${MENV[@]}" bash "$A" --once >"$TMP/out" 2>&1 || fail 'the timeout run failed'
tk="$(sed -n "s|^timeout -k 30 \([0-9]*\) $TMP/bin/mig-wrap --budget 120 --journal $MJ.*|\1|p" "$MOCK_LOG")"
[[ "$tk" =~ ^[0-9]+$ ]] && ((tk > 7000 && tk <= 7050)) || fail "the move was not bounded at the unit's bound: $(grep -E '^(timeout|migrate)' "$MOCK_LOG")"
grep -qx 'TimeoutStartSec=2h' "$SRC/deploy/sbx/sbx-host-agent.service" && grep -q '^ONCE_TIMEOUT_S=7200 ' "$A" || fail "the agent's bound is not the unit's TimeoutStartSec"
for bad in 59 7201 x 0600; do
  rc=0; SBX_AGENT_MIGRATE_BUDGET_S="$bad" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] && grep -q 'SBX_AGENT_MIGRATE_BUDGET_S must be' "$TMP/out" || fail "accepted SBX_AGENT_MIGRATE_BUDGET_S='$bad' (rc $rc)"
done
mig_setup
printf '%s' "$DRAINED" >"$TMP/state/ctl-post-$MW"
touch "$TMP/state/locked-6"
monce || fail 'the locked run failed'
grep -q 'a migration step holds the migration lock' "$TMP/out" && [[ "$(mrep)" == '[]' ]] && ! grep -q '^migrate-workspaces --budget' "$MOCK_LOG" || fail "a held lock: $(mrep)"
rm -f "$TMP/state/locked-6"
# A malformed entry: an error line, nothing asked.
jq '.migrate[0].attempt = "1"' "$TMP/state/wanted-answer" >"$TMP/wa.tmp" && mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
mwo || fail 'the malformed entry run failed'
grep -q '"why":"a migrate entry is malformed' "$TMP/out" && ! grep -qF "$MPOST" "$MOCK_LOG" || fail 'a malformed entry was acted on'
mig_setup; rm -rf "$DSH" "$TMP/srv/migrate" "$TMP/srv/workspaces"; rm -f "$TMP/workers/"* "$TMP/state/active-"* "$TMP/state/ctl-"* "$TMP/state/mig-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'the move runs with SBX_AGENT_MIGRATE_BUDGET_S as its budget, under timeout at what is left of the unit'"'"'s 2 h bound (not the budget); bad budgets are refused; a held lock skips; a malformed entry is an error line'

# 87. a migration's workers are its steps' alone (review R11-R13): an undo's target listed in
#     preempt, with stale defaults, its drain asked and draining: never asked drain-if-idle,
#     reinstalled, or swept (DELETE /drain undoing the undo's own drain).
renew_setup
rm -f "$TMP/state/drain-"* "$TMP/state/ctl-"*
rm -rf "$TMP/srv/drain" "$TMP/srv/migrate"
mkdir -p "$DSH"
printf 'SH_WORKSPACE_SHARED=1\n' >>"$TMP/workers/$WA.env"
printf 'SH_WORKSPACE_IDLE=600\n' >>"$TMP/host-agent/worker-defaults.env"
printf '{"drained":true}' >"$TMP/state/drain-$WA"; printf '%s' "$DRAINING" >"$TMP/state/ctl-post-$WA"
jq -n --arg h "$HA" --arg w "$WA" --arg o "$MW" '{run: [{template: "tpl-a", buildId: $h, worker: $w}], stop: [], starting: [],
    preempt: [{worker: $w, buildId: $h}],
    migrate: [{worker: $o, toWorker: $w, toBuild: $h, ownerEpoch: 4, graceSeconds: 30, since: 1000, attempt: 2, state: "undoing", undo: true, keys: [],
      toOwner: {host: "host-1", epoch: 4}}]}' \
  >"$TMP/state/wanted-answer"
SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$DSH" MOCK_NOW=100 ai || fail 'the held-target run failed'
grep -q "^POST $WA " "$TMP/state/ctl-calls" || fail "the undo's target was not asked to drain: $(cat "$TMP/state/ctl-calls" 2>/dev/null)"
grep -q "^DELETE $WA" "$TMP/state/ctl-calls" && fail "the lost-drain sweep undid the undo's drain"
grep -q -- '-X POST http://localhost/drain-if-idle' "$MOCK_LOG" && fail "the undo's target was asked drain-if-idle (preempted)"
grep -q '^install-host ' "$MOCK_LOG" && fail "the undo's target was reinstalled for its defaults"
grep -q "systemctl stop sbx-worker@$WA.service" "$MOCK_LOG" && fail "the draining undo target was stopped by another step"
# With no preempt listing it (which the sweep defers to), the sweep still leaves it alone.
jq 'del(.preempt)' "$TMP/state/wanted-answer" >"$TMP/wa.tmp" && mv "$TMP/wa.tmp" "$TMP/state/wanted-answer"
rm -f "$TMP/state/ctl-calls"
SBX_WORKER_BIN="$TMP/fence-worker" SBX_SHARED="$DSH" MOCK_NOW=100 ai || fail 'the held-target run without preempt failed'
grep -q "^DELETE $WA" "$TMP/state/ctl-calls" && fail "the lost-drain sweep undid the undo's drain"
printf 'RELAY_ADDR=relay.example.invalid:443\nRELAY_TLS=1\n' >"$TMP/host-agent/worker-defaults.env"
rm -rf "$TMP/srv/drain" "$TMP/srv/migrate" "$DSH"; rm -f "$TMP/state/ctl-"* "$TMP/state/drain-"*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass "an undo's target is never preempted, reinstalled for its defaults, or swept while the undo drains it"

# 63. A journal read never stalls the run. systemd starts the units with SIGPIPE ignored unless they
#     say IgnoreSIGPIPE=no, and bash cannot un-ignore a signal ignored at its start: journalctl piped
#     to head then never gets SIGPIPE when head has its batch, and reads on to the journal's end
#     while the run waits. The units say no; every read gets SIGPIPE back (env --default-signal=PIPE,
#     where env has it) and is bounded by SBX_AGENT_JOURNAL_TIMEOUT_S. A read stopped at the bound
#     is an error line, never the run's end, and never makes the cursor stale: a full batch is used,
#     a short one is not (the next run reads it again); a cursor check stopped before it named the
#     entry keeps the cursor and skips the step this run.
for u in sbx-host-agent.service sbx-host-agent-wanted.service; do
  grep -qx 'IgnoreSIGPIPE=no' "$SRC/deploy/sbx/$u" || fail "$u leaves SIGPIPE ignored (no IgnoreSIGPIPE=no)"
done
printf '{"run":[],"stop":[],"egressSids":["%s"]}' "$SID" >"$TMP/state/wanted-answer"
touch "$TMP/state/active-moca-egress.service"
rm -f "$TMP/state/journal"; rm -rf "$TMP/srv/egress."*
# jr: one --wanted-only run with the journal bound at 2 s, under an outer bound of 30 s (a run that
# waits on journalctl fails here, not by hanging the suite); JR_RC its status, JR_S its seconds.
jr() {
  : >"$MOCK_LOG"; rm -f "$TMP/state/wanted-read" "$TMP/state/egress-posts"
  local t0=$SECONDS
  JR_RC=0; SBX_AGENT_JOURNAL_TIMEOUT_S=2 timeout -k 5 30 bash "$A" --wanted-only >"$TMP/out" 2>&1 || JR_RC=$?
  JR_S=$((SECONDS - t0))
}
# A batch read whose journalctl ignores SIGPIPE and writes on: stopped at the bound, its full batch used.
echo ignore >"$TMP/state/journal-forever"
jr
[[ "$JR_RC" == 0 && "$JR_S" -lt 25 ]] || fail "the run with a journalctl that never ends did not finish (rc $JR_RC after $JR_S s)"
grep -q 'egress: the journal read went on past its batch and was stopped (exit 124; the bound is 2 s); the batch is used' "$TMP/out" ||
  fail 'a read stopped at the bound is not an error line'
grep -q '"agent":"summary"' "$TMP/out" || fail 'the run did not reach its summary'
[[ "$(<"$TMP/srv/egress.cursor")" == cf1 && ! -e "$TMP/srv/egress.cursor.stale" ]] || fail 'the full batch of a stopped read was not used'
# Stopped before a whole batch (nothing yet): nothing taken, the cursor kept, not called stale. (The
# journal has cf1, so the cursor check names it; the read after it never ends.)
entry cf1 'moca-egress: serving 3 allowlist entries' 1 >"$TMP/state/journal"
echo silent >"$TMP/state/journal-forever"
jr
[[ "$JR_RC" == 0 && "$JR_S" -lt 25 ]] || fail "the run with a silent journalctl did not finish (rc $JR_RC after $JR_S s)"
grep -q 'egress: the journal read was stopped before its batch (exit 124; the bound is 2 s); nothing taken from it, the cursor kept' "$TMP/out" ||
  fail 'a short stopped read is not an error line'
[[ "$(<"$TMP/srv/egress.cursor")" == cf1 && ! -e "$TMP/srv/egress.cursor.stale" ]] || fail 'a short stopped read moved the cursor or made it stale'
grep -q 'no longer valid' "$TMP/out" && fail 'a short stopped read was said stale'
# With SIGPIPE ignored by the agent's parent (as systemd's default does) and a journalctl that does
# not ignore it itself, journalctl gets it back: the read ends when head has its batch, not at the bound.
if env --default-signal=PIPE true >/dev/null 2>&1; then
  rm -rf "$TMP/srv/egress."*; echo default >"$TMP/state/journal-forever"
  : >"$MOCK_LOG"; rm -f "$TMP/state/wanted-read"
  t0=$SECONDS rc=0
  (trap '' PIPE; SBX_AGENT_JOURNAL_TIMEOUT_S=20 exec timeout -k 5 30 bash "$A" --wanted-only) >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 0 ]] || fail "the run with SIGPIPE ignored did not finish (rc $rc after $((SECONDS - t0)) s)"
  ((SECONDS - t0 < 15)) || fail "the run with SIGPIPE ignored waited $((SECONDS - t0)) s for journalctl"
  grep -q 'went on past its batch' "$TMP/out" && fail 'journalctl did not get SIGPIPE back (stopped by the time bound)'
  [[ "$(<"$TMP/srv/egress.cursor")" == cf1 ]] || fail 'the batch of a read ended by SIGPIPE was not used'
  pass "with SIGPIPE ignored by the agent's parent, journalctl gets it back and the read ends with head"
else
  echo "skip - this env has no --default-signal (not GNU coreutils 8.31+): the SIGPIPE-ignored-parent case runs on Linux"
fi
rm -f "$TMP/state/journal-forever"
# The cursor check (--cursor, piped to head -n 1), never ending and ignoring SIGPIPE: having printed
# the cursor's entry, the cursor is good and the read goes on after it; stopped with nothing printed,
# or killed by a signal, the cursor is kept, never called stale: no read from this boot, the step
# skipped, checked again next run.
{ entry c1 "$EV"; entry c2 'moca-egress: serving 3 allowlist entries'; } >"$TMP/state/journal"
rm -rf "$TMP/srv/egress."*; printf 'c1' >"$TMP/srv/egress.cursor"
echo entry >"$TMP/state/journal-forever-check"
jr
[[ "$JR_RC" == 0 && "$JR_S" -lt 25 ]] || fail "the run with a cursor check that never ends did not finish (rc $JR_RC after $JR_S s)"
grep -q 'egress: the journal cursor check went on past its entry and was stopped (exit 124; the bound is 2 s); the cursor is good' "$TMP/out" ||
  fail 'the stopped cursor check is not an error line'
grep -q -- '--after-cursor c1' "$MOCK_LOG" || fail 'a good cursor whose check was stopped was not read after'
[[ "$(<"$TMP/srv/egress.cursor")" == c2 && ! -e "$TMP/srv/egress.cursor.stale" ]] || fail 'a good cursor whose check was stopped was called stale'
echo silent >"$TMP/state/journal-forever-check"
jr
[[ "$JR_RC" == 0 && "$JR_S" -lt 25 ]] || fail "the run with a silent cursor check did not finish (rc $JR_RC after $JR_S s)"
grep -q 'egress: the journal cursor check was stopped before it named the entry (exit 124; the bound is 2 s); the cursor kept' "$TMP/out" ||
  fail 'the silent stopped check is not an error line'
[[ "$(<"$TMP/srv/egress.cursor")" == c2 && ! -e "$TMP/srv/egress.cursor.stale" ]] || fail 'a cursor check stopped at the bound made the cursor stale'
grep -q 'no longer valid' "$TMP/out" && fail 'a cursor check stopped at the bound was said stale'
grep -Eq 'journalctl -u moca-egress.service .*(-b|--after-cursor)' "$MOCK_LOG" && fail 'read the journal after a stopped cursor check'
echo killed >"$TMP/state/journal-forever-check"
jr
[[ "$JR_RC" == 0 ]] || fail "the run with a killed cursor check failed (rc $JR_RC)"
grep -q 'egress: the journal cursor check was stopped before it named the entry (exit 143;' "$TMP/out" || fail 'the killed check is not an error line'
[[ "$(<"$TMP/srv/egress.cursor")" == c2 && ! -e "$TMP/srv/egress.cursor.stale" ]] || fail 'a killed cursor check made the cursor stale'
rm -f "$TMP/state/journal-forever-check"
# Bad values are refused before anything is asked of the control plane; empty is the default (60).
for bad in 0 3601 x 01 ' 5'; do
  : >"$MOCK_LOG"
  rc=0; SBX_AGENT_JOURNAL_TIMEOUT_S="$bad" bash "$A" --wanted-only >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] && grep -q 'SBX_AGENT_JOURNAL_TIMEOUT_S must be' "$TMP/out" || fail "accepted SBX_AGENT_JOURNAL_TIMEOUT_S='$bad' (rc $rc)"
  [[ ! -s "$MOCK_LOG" ]] || fail "called the control plane before refusing SBX_AGENT_JOURNAL_TIMEOUT_S='$bad'"
done
SBX_AGENT_JOURNAL_TIMEOUT_S='' bash "$A" --wanted-only >"$TMP/out" 2>&1 || fail 'an empty SBX_AGENT_JOURNAL_TIMEOUT_S (the default) was refused'
rm -f "$TMP/state/journal" "$TMP/state/active-moca-egress.service"; rm -rf "$TMP/srv/egress."*
printf '{"run":[],"stop":[]}' >"$TMP/state/wanted-answer"
pass 'a journal read or cursor check that never ends is stopped at SBX_AGENT_JOURNAL_TIMEOUT_S (an error line, the run goes on, a full batch used, a short one not, a cursor never called stale for it), the units set IgnoreSIGPIPE=no, bad values refused'

echo 'all host-agent.sh tests passed'
