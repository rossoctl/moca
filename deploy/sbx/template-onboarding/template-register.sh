#!/usr/bin/env bash
# deploy/sbx/template-onboarding/template-register.sh -- on the operator's machine, add a built template to SBX0's inputs,
# or retire a worker from them (docs/operate/sandbox-service/runbook.md §5, steps 2-4, for deployments without a host agent).
#
#   deploy/sbx/template-onboarding/template-register.sh --env-file FILE RECORD [--apply]
#   deploy/sbx/template-onboarding/template-register.sh --env-file FILE --retire WORKER_ID [--apply]
#   deploy/sbx/template-onboarding/template-register.sh --env-file FILE --remove TEMPLATE_ID [--apply]
#   deploy/sbx/template-onboarding/template-register.sh --env-file FILE --retire-migrated WORKER_ID [--apply]
#
# FILE is setup.sh's env file. It must assign SBX_WORKERS on one line of its own and name
# SBX_TEMPLATES_FILE; this script edits that line and that file, nothing else. RECORD is the
# template record deploy/sbx/template-onboarding/template-build.sh wrote on the KVM host
# ($SBX_SRV/templates/<snapshot>.json, schema moca-sbx-template/1), copied here.
#
#   RECORD          adds the record's worker to SBX_WORKERS and its {id, worker, description, tools}
#                   to the templates file. A template id already listed is an update, versioned
#                   (docs/operate/sandbox-service/runbook.md §5): its entry moves to the new worker, and the old worker STAYS in
#                   SBX_WORKERS so its live sandboxes keep working until it is retired.
#   --retire W      drops worker W from SBX_WORKERS once no template names it (its token is revoked by
#                   the next setup.sh; its sandboxes stop working at once: retire it only when it
#                   serves no live sandbox, docs/operate/sandbox-service/runbook.md §5).
#   --remove T      drops template T's entry and its worker (the reverse of adding it).
#   --retire-migrated W
#                   after W's migration to a store build (host failover plan 5, D9 step 7; the
#                   template store on): marks W's entry "retired": true and drops W from SBX_WORKERS
#                   and from SBX_EGRESS_HOSTS (one plain line), so the next setup.sh revokes W's
#                   attach token. Refused unless the cluster says W is past its migration: read by
#                   kubectl from the control plane's template store, W's migration done and
#                   acknowledged by its host and W's build retired there (mocactl sbx templates
#                   retire), and from Redis, no live sandbox naming W. Offline it says what to check
#                   and refuses --apply. The order (D9 step 7): retire the build in the control
#                   plane (the point of no return: no undo after it), this, setup.sh, then
#                   install-host.sh --uninstall W on its host.
#
# A re-run with nothing to change changes nothing and says so. Without --apply it prints the
# setup.sh to run; with --apply it runs it (the cluster side: a template change rolls the control
# plane only). Installing or uninstalling the worker on its KVM host is install-host.sh's.
#
# Exit: 0 done (or nothing to do); 1 refused; 2 usage.
set -euo pipefail

# SBX0's own scripts are one level up (deploy/sbx/): lib.sh and setup.sh.
SBX_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/sbx/lib.sh
. "$SBX_DIR/lib.sh"
TEMPLATE_ID_RE='^[a-z0-9][a-z0-9-]{0,30}$'
: "${SBX_SETUP:=$SBX_DIR/setup.sh}"

log() { printf '==> %s\n' "$*"; }
die() { echo "deploy/sbx/template-onboarding/template-register.sh: $*" >&2; exit 1; }
usage() {
  echo 'usage: template-register.sh --env-file FILE (RECORD | --retire WORKER_ID | --remove TEMPLATE_ID | --retire-migrated WORKER_ID) [--apply]' >&2
  exit 2
}

ENV_FILE='' RECORD='' RETIRE='' REMOVE='' MIGRATED='' APPLY=''
while (($#)); do
  case "$1" in
  --env-file) [[ $# -ge 2 ]] || usage; ENV_FILE="$2"; shift 2 ;;
  --retire) [[ $# -ge 2 ]] || usage; RETIRE="$2"; shift 2 ;;
  --remove) [[ $# -ge 2 ]] || usage; REMOVE="$2"; shift 2 ;;
  --retire-migrated) [[ $# -ge 2 ]] || usage; MIGRATED="$2"; shift 2 ;;
  --apply) APPLY=1; shift ;;
  -h | --help) usage ;;
  -*) echo "template-register.sh: unknown argument $1" >&2; usage ;;
  *) [[ -z "$RECORD" ]] || usage; RECORD="$1"; shift ;;
  esac
done
[[ -n "$ENV_FILE" ]] || usage
(( (${RECORD:+1} + 0) + (${RETIRE:+1} + 0) + (${REMOVE:+1} + 0) + (${MIGRATED:+1} + 0) == 1 )) || usage
[[ -f "$ENV_FILE" ]] || die "no env file $ENV_FILE"
command -v jq >/dev/null || die 'needs jq'

# Only an SBX_WORKERS this script can rewrite: one plain assignment line, nothing else on it. Checked
# before the file is read, so a line it would misread is refused, not sourced.
n="$(grep -c -E '^[[:space:]]*(export[[:space:]]+)?SBX_WORKERS=' "$ENV_FILE" || true)"
[[ "$n" == 1 ]] || die "$ENV_FILE must assign SBX_WORKERS on exactly one line (found $n); edit it by hand"
grep -q -E '^SBX_WORKERS=("[A-Za-z0-9_ ]*"|[A-Za-z0-9_]*)[[:space:]]*$' "$ENV_FILE" ||
  die "$ENV_FILE's SBX_WORKERS line is not a plain SBX_WORKERS=\"id id ...\"; edit it by hand"
# The env file's inputs, read the way setup.sh reads them (sourced, without nounset), in a subshell
# so nothing else of it reaches this script.
env_value() {
  (
    set +u -a
    # shellcheck disable=SC1090 # the operator's own settings file
    . "$ENV_FILE"
    eval "printf '%s' \"\${$1:-}\""
  )
}
TEMPLATES="$(env_value SBX_TEMPLATES_FILE)"
WORKERS="$(env_value SBX_WORKERS)"
[[ -n "$TEMPLATES" && -f "$TEMPLATES" ]] || die "SBX_TEMPLATES_FILE in $ENV_FILE does not name a file"
jq -e 'type == "array"' "$TEMPLATES" >/dev/null 2>&1 || die "$TEMPLATES is not a JSON list"
EGRESS="$(env_value SBX_EGRESS_HOSTS)"
# Only --retire-migrated rewrites SBX_EGRESS_HOSTS (it drops one worker), and only one plain line of it.
[[ -z "$EGRESS" || -n "$MIGRATED" ]] ||
  die "$ENV_FILE sets SBX_EGRESS_HOSTS, which names template workers by host: change templates there by hand (docs/operate/sandbox-service/runbook.md §5)"
if [[ -n "$EGRESS" ]]; then
  n="$(grep -c -E '^[[:space:]]*(export[[:space:]]+)?SBX_EGRESS_HOSTS=' "$ENV_FILE" || true)"
  [[ "$n" == 1 ]] && grep -q -E '^SBX_EGRESS_HOSTS=("[A-Za-z0-9_=,;-]*"|[A-Za-z0-9_=,;-]*)[[:space:]]*$' "$ENV_FILE" ||
    die "$ENV_FILE must assign SBX_EGRESS_HOSTS on exactly one line, a plain SBX_EGRESS_HOSTS=\"kvm-a=w1,w2;kvm-b=w3\", for --retire-migrated to drop a worker from it; edit it by hand"
fi

has_worker() { [[ " $WORKERS " == *" $1 "* ]]; }
# Drops worker $1 from the space-separated id list NEW_WORKERS.
drop_worker() {
  # shellcheck disable=SC2086 # the id list, split on purpose
  NEW_WORKERS="$(printf '%s\n' $NEW_WORKERS | grep -vx -- "$1" | tr '\n' ' ')"
  NEW_WORKERS="${NEW_WORKERS% }"
}
# Unquoted on purpose: SBX_WORKERS is a space-separated list of ids (WORKER_RE: no glob characters).
# shellcheck disable=SC2086
NEW_WORKERS="$(printf '%s ' $WORKERS)"
NEW_WORKERS="${NEW_WORKERS% }"
NEW_TEMPLATES="$(jq -c . "$TEMPLATES")"
NEW_EGRESS="$EGRESS"
CHANGES=()

# The cluster's word on a migrated worker (--retire-migrated): read by kubectl, as status.sh reads
# Redis, from SBX_NAMESPACE. cp_file REL prints the control plane's $SH_PROVENANCE_DIR/REL (nothing
# for a missing file), failing only when it cannot be read.
NS="$(env_value SBX_NAMESPACE)"
cp_file() {
  # shellcheck disable=SC2016 # expanded in the control plane's container, not here
  kubectl exec -n "$NS" deploy/moca-control-plane -c control-plane -- \
    sh -c 'f="$SH_PROVENANCE_DIR/$1"; [ ! -e "$f" ] || cat "$f"' sh "$1" </dev/null 2>/dev/null
}
# The live sandboxes whose record names worker $1, one id per line (the control plane's keys,
# sandbox-redis.ts: sbx:live scores each live id by its expiry, a delete takes it out; the record is
# the hash sbx:sandbox:<id>).
LIVE_LUA='local out = {}
for _, id in ipairs(redis.call("ZRANGEBYSCORE", KEYS[1], "(" .. ARGV[1], "+inf")) do
  if redis.call("HGET", "sbx:sandbox:" .. id, "worker") == ARGV[2] then out[#out + 1] = id end
end
return out'
live_on() {
  kubectl exec -n "$NS" statefulset/redis -c redis -- redis-cli --raw EVAL "$LIVE_LUA" 1 sbx:live "$(date +%s)" "$1" \
    </dev/null 2>/dev/null
}
# Refuses unless W ($1, of template $2) is past its migration; OFFLINE=1 when the cluster could not be
# read (nothing is refused for what was not read: the caller says what to check).
OFFLINE=''
check_migrated() {
  local w="$1" t="$2" mig doc state build live
  [[ -n "$NS" ]] || { OFFLINE=1; return 0; }
  mig="$(cp_file migrations.json)" && doc="$(cp_file "catalog/$t.json")" && live="$(live_on "$w")" ||
    { OFFLINE=1; return 0; }
  [[ -n "$mig" ]] && jq -e --arg w "$w" '.migrations | has($w)' <<<"$mig" >/dev/null 2>&1 ||
    die "$w was never migrated (no migration in the control plane's migrations.json): --retire-migrated is for a migrated worker (mocactl sbx admin migrate); --remove drops a template"
  state="$(jq -r --arg w "$w" '.migrations[$w].state' <<<"$mig")"
  [[ "$state" == "done" ]] || die "$w's migration is $state, not done: finish it (or migrate it again) before retiring it"
  jq -e --arg w "$w" '.migrations[$w] | .acked == .attempt' <<<"$mig" >/dev/null ||
    die "$w's migration is done, but its host has not acknowledged it yet: wait for the host agent's next pass"
  build="$(jq -r --arg w "$w" '[.builds[]? | select(.worker == $w and (.buildId | startswith("sha256:") | not))][0] // empty | "\(.buildId) \(.status)"' <<<"$doc" 2>/dev/null)"
  [[ -n "$build" ]] || die "the control plane's catalog has no build of template $t on worker $w"
  [[ "${build#* }" == retired ]] ||
    die "$w's build ${build%% *} is ${build#* }: retire it in the control plane first: mocactl sbx templates retire $t --build ${build%% *} (the point of no return: no undo after it)"
  if [[ -n "$live" ]]; then
    die "$(printf '%s\n' "$live" | grep -c .) live sandboxes still name $w ($(printf '%s' "$live" | tr '\n' ' ' | sed 's/ $//')): their migration did not rewrite them; find out why before retiring $w"
  fi
}

if [[ -n "$RECORD" ]]; then
  [[ -f "$RECORD" ]] || die "no record $RECORD"
  jq -e --arg tre "$TEMPLATE_ID_RE" --arg wre "$WORKER_RE" '.schema == "moca-sbx-template/1"
    and (.id | type == "string" and test($tre))
    and (.worker | type == "string" and test($wre) and . != "DIR")
    and (.description | type == "string") and (.tools | type == "array" and all(.[]; type == "string"))
    and (.egress | type == "boolean") and (.snapshot | type == "string")' "$RECORD" >/dev/null 2>&1 ||
    die "$RECORD is not a template record (schema moca-sbx-template/1, from template-build.sh)"
  ID="$(jq -r .id "$RECORD")" W="$(jq -r .worker "$RECORD")"
  ENTRY="$(jq -c '{id, worker, description, tools}' "$RECORD")"
  other="$(jq -r --arg w "$W" --arg id "$ID" '[.[] | select(.worker == $w and .id != $id) | .id] | join(" ")' <<<"$NEW_TEMPLATES")"
  [[ -z "$other" ]] || die "worker $W already serves template $other (one worker per template)"
  ! jq -e --arg id "$ID" 'any(.[]; .id == $id and .retired == true)' <<<"$NEW_TEMPLATES" >/dev/null ||
    die "template $ID is retired (its worker was migrated to a store build): build it there instead (mocactl sbx templates build)"
  old="$(jq -r --arg id "$ID" '.[] | select(.id == $id) | .worker' <<<"$NEW_TEMPLATES")"
  if [[ -z "$old" ]]; then
    NEW_TEMPLATES="$(jq -c --argjson e "$ENTRY" '. + [$e]' <<<"$NEW_TEMPLATES")"
    CHANGES+=("template $ID added, served by $W")
  elif [[ "$(jq -c --arg id "$ID" '.[] | select(.id == $id)' <<<"$NEW_TEMPLATES")" != "$ENTRY" ]]; then
    NEW_TEMPLATES="$(jq -c --argjson e "$ENTRY" --arg id "$ID" 'map(if .id == $id then $e else . end)' <<<"$NEW_TEMPLATES")"
    if [[ "$old" != "$W" ]]; then
      CHANGES+=("template $ID moves from $old to $W: $old stays in SBX_WORKERS so its sandboxes keep working; retire it with --retire $old once it serves none (docs/operate/sandbox-service/runbook.md §5)")
    else
      CHANGES+=("template $ID's description or tools updated")
    fi
  fi
  has_worker "$W" || { NEW_WORKERS="${NEW_WORKERS:+$NEW_WORKERS }$W"; CHANGES+=("worker $W added to SBX_WORKERS"); }
elif [[ -n "$RETIRE" ]]; then
  [[ "$RETIRE" =~ $WORKER_RE ]] || die "'$RETIRE' is not a worker id"
  used="$(jq -r --arg w "$RETIRE" '[.[] | select(.worker == $w and .retired != true) | .id] | join(" ")' <<<"$NEW_TEMPLATES")"
  [[ -z "$used" ]] || die "worker $RETIRE still serves template $used: register its new version first, or --remove the template"
  if has_worker "$RETIRE"; then
    drop_worker "$RETIRE"
    CHANGES+=("worker $RETIRE retired: the next setup.sh revokes its token and deletes its bundle")
  fi
elif [[ -n "$MIGRATED" ]]; then
  W="$MIGRATED"
  [[ "$W" =~ $WORKER_RE ]] || die "'$W' is not a worker id"
  # The env list is the catalog without the store, where a retired entry would be served.
  [[ "$(env_value SBX_TEMPLATE_STORE)" == 1 ||
    ("$(env_value SBX_PROFILE)" == combined && "$(env_value SBX_TEMPLATE_STORE)" != 0) ]] ||
    die "--retire-migrated needs the template store (SBX_TEMPLATE_STORE=1 in $ENV_FILE): a migration needs it, and without it the templates file is the catalog"
  T="$(jq -r --arg w "$W" '[.[] | select(.worker == $w) | .id][0] // empty' <<<"$NEW_TEMPLATES")"
  [[ -n "$T" ]] || die "no template in $TEMPLATES names worker $W"
  in_egress=''
  [[ ",${EGRESS//[;=]/,}," != *",$W,"* ]] || in_egress=1
  if ! jq -e --arg w "$W" 'any(.[]; .worker == $w and .retired == true)' <<<"$NEW_TEMPLATES" >/dev/null ||
    has_worker "$W" || [[ -n "$in_egress" ]]; then
    check_migrated "$W" "$T"
    [[ -z "$OFFLINE" || -z "$APPLY" ]] ||
      die "could not read the cluster (kubectl, namespace ${NS:-unset}) to check $W is past its migration: not applying; re-run where kubectl reaches it, or without --apply and check by hand"
    NEW_TEMPLATES="$(jq -c --arg w "$W" 'map(if .worker == $w then . + {retired: true} else . end)' <<<"$NEW_TEMPLATES")"
    CHANGES+=("template $T marked retired: $W was migrated to a store build")
    if has_worker "$W"; then
      drop_worker "$W"
      CHANGES+=("worker $W retired: the next setup.sh revokes its attach token and deletes its bundle")
    fi
    if [[ -n "$in_egress" ]]; then
      # Each host's list without W: kvm-b=w2,w3 -> kvm-b=w3 (a host left with none needs SBX_TEMPLATE_HOSTS).
      NEW_EGRESS="$(printf '%s' "$EGRESS" | tr ';' '\n' | awk -F= -v w="$W" 'BEGIN { OFS = "=" }
        { n = split($2, ws, ","); out = ""; for (i = 1; i <= n; i++) if (ws[i] != w) out = out (out == "" ? "" : ",") ws[i]
          print $1, out }' | paste -sd ';' -)"
      CHANGES+=("$W dropped from SBX_EGRESS_HOSTS")
      for h in $(printf '%s' "$NEW_EGRESS" | tr ';' '\n' | sed -n 's/^\([^=]*\)=$/\1/p'); do
        [[ ";$EGRESS;" == *";$h=;"* ]] ||
          CHANGES+=("host $h is left with no worker in SBX_EGRESS_HOSTS: setup.sh accepts that only for a host in SBX_TEMPLATE_HOSTS (its agent installs what it serves); otherwise drop its entry by hand")
      done
    fi
  fi
else
  [[ "$REMOVE" =~ $TEMPLATE_ID_RE ]] || die "'$REMOVE' is not a template id"
  W="$(jq -r --arg id "$REMOVE" '.[] | select(.id == $id) | .worker' <<<"$NEW_TEMPLATES")"
  if [[ -n "$W" ]]; then
    NEW_TEMPLATES="$(jq -c --arg id "$REMOVE" 'map(select(.id != $id))' <<<"$NEW_TEMPLATES")"
    [[ "$(jq 'length' <<<"$NEW_TEMPLATES")" -gt 0 ]] || die "template $REMOVE is the only one: SBX0 needs at least one"
    # shellcheck disable=SC2086 # the id list, split on purpose
    NEW_WORKERS="$(printf '%s\n' $NEW_WORKERS | grep -vx -- "$W" | tr '\n' ' ')"
    NEW_WORKERS="${NEW_WORKERS% }"
    CHANGES+=("template $REMOVE removed, and its worker $W: its sandboxes stop working at once")
  fi
fi

if ((${#CHANGES[@]} == 0)); then
  log "nothing to change in $ENV_FILE or $TEMPLATES"
  [[ -z "$APPLY" ]] || log 'not running setup.sh: nothing changed'
  exit 0
fi
[[ -n "$NEW_WORKERS" ]] || die 'SBX_WORKERS would be empty'

# Write both files whole, through a temporary file beside each, keeping their modes: a failure part
# way leaves the previous file, never half of one. A path that is a symlink is written through to the
# file it names, with that file's mode, so the link stays a link: replacing the link itself would
# leave a regular file with the link's own mode (0777 on Linux) in its place.
resolve_link() {
  local p="$1" l n=0
  while [[ -L "$p" ]]; do
    ((n++ < 40)) || die "$1: too many levels of symbolic links"
    l="$(readlink "$p")"
    if [[ "$l" == /* ]]; then p="$l"; else p="$(dirname "$p")/$l"; fi
  done
  printf '%s' "$p"
}
write_file() {
  local path tmp mode
  path="$(resolve_link "$1")"
  [[ -f "$path" ]] || die "$1: not a regular file (or a link to one)"
  mode="$(stat -L -c '%a' "$path" 2>/dev/null || stat -L -f '%Lp' "$path")"
  tmp="$(mktemp "$path.XXXXXX")"
  cat >"$tmp"
  chmod "$mode" "$tmp"
  mv "$tmp" "$path"
}
jq . <<<"$NEW_TEMPLATES" | write_file "$TEMPLATES"
# SBX_EGRESS_HOSTS's line is rewritten only when --retire-migrated changed it.
eg=''
[[ "$NEW_EGRESS" == "$EGRESS" ]] || eg=1
awk -v line="SBX_WORKERS=\"$NEW_WORKERS\"" -v egress="SBX_EGRESS_HOSTS=\"$NEW_EGRESS\"" -v eg="$eg" \
  '/^SBX_WORKERS=/ { print line; next } eg && /^SBX_EGRESS_HOSTS=/ { print egress; next } { print }' "$ENV_FILE" |
  write_file "$ENV_FILE"
for c in "${CHANGES[@]}"; do log "$c"; done
log "SBX_WORKERS=\"$NEW_WORKERS\" in $ENV_FILE; the templates in $TEMPLATES"

if [[ -n "$OFFLINE" ]]; then
  log "WARNING: could not read the cluster (kubectl, namespace ${NS:-unset}): check before running setup.sh that $W's migration is done and acknowledged (mocactl sbx admin migrations), its build is retired (mocactl sbx templates show $T), and no live sandbox names $W"
fi
if [[ -n "$APPLY" ]]; then
  log "running $SBX_SETUP --env-file $ENV_FILE"
  "$SBX_SETUP" --env-file "$ENV_FILE"
else
  log "next: $SBX_SETUP --env-file $ENV_FILE (or re-run this with --apply)"
fi
if [[ -n "$RECORD" ]]; then
  egress=''
  [[ "$(jq -r .egress "$RECORD")" == true ]] || egress=' --no-egress'
  log "then on the KVM host: sudo deploy/sbx/install-host.sh <bundle of $W> --snapshot $(jq -r .snapshot "$RECORD") --budget-mb <at least $(jq -r '.min_budget_mb // "see docs/operate/sandbox-service/runbook.md §1"' "$RECORD")>$egress"
elif [[ -n "$RETIRE$REMOVE$MIGRATED" && -n "${W:-$RETIRE}" ]]; then
  log "then on its KVM host: sudo deploy/sbx/install-host.sh --uninstall ${W:-$RETIRE}"
fi
