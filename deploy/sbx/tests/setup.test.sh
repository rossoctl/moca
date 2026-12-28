#!/usr/bin/env bash
# Cluster-free tests for deploy/sbx/setup.sh (SBX0 1b). kubectl is a mock on PATH that keeps Secrets
# and ConfigMaps as JSON files and logs every argv, so the tests can prove what was applied and that
# no token or key ever reached argv. The generated overlay is also rendered with the real
# `kubectl kustomize`, so its patches are proven to apply.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
REAL_KUBECTL="$(command -v kubectl || true)"
[[ -n "$REAL_KUBECTL" ]] || { echo "FAIL: kubectl is required (kubectl kustomize renders the generated overlay)" >&2; exit 1; }
export MOCK_LOG="$TMP/mock.log" MOCK_STATE="$TMP/state"
mkdir -p "$TMP/bin" "$MOCK_STATE"

fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }

# A copy of the repo's deploy tree, so .generated/ lands in TMP (and its overlay can be rendered).
REPO="$TMP/repo"
mkdir -p "$REPO/deploy"
cp -R "$SRC/deploy/sbx" "$REPO/deploy/sbx"
cp -R "$SRC/deploy/k8s" "$REPO/deploy/k8s"
rm -rf "$REPO/deploy/sbx/.generated" "$REPO/deploy/sbx/.generated-"* "$REPO/deploy/k8s/.generated"
SETUP="$REPO/deploy/sbx/setup.sh"
GEN="$REPO/deploy/sbx/.generated"

cat >"$TMP/bin/kubectl" <<'MOCK'
#!/usr/bin/env bash
printf 'kubectl %s\n' "$*" >>"$MOCK_LOG"
args=("$@")
ns=''
for ((i = 0; i < ${#args[@]}; i++)); do [[ "${args[$i]}" == -n ]] && ns="${args[$((i + 1))]}"; done
case "$1 $2" in
'get configmaps')
  [[ "$ns" != "${MOCK_NO_NAMESPACE:-}" ]] || { echo "Error from server (NotFound): namespaces \"$ns\" not found" >&2; exit 1; }
  exit 0 ;;
'get secret')
  f="$MOCK_STATE/secret-$3.json"
  # MOCK_BLANK_GET=NAME: that Secret reads back with no data (emptied by someone else mid-run).
  # MOCK_FAIL_GET=NAME: reading that Secret fails (a transient API or RBAC error).
  [[ "$3" != "${MOCK_FAIL_GET:-}" ]] || { echo 'Error from server (InternalError): etcdserver: request timed out' >&2; exit 1; }
  # MOCK_FAIL_GET_LATE=NAME: the same, but only once the relay's rollout has been waited on.
  [[ "$3" != "${MOCK_FAIL_GET_LATE:-}" || ! -f "$MOCK_STATE/relay-rolled" ]] ||
    { echo 'Error from server (InternalError): etcdserver: request timed out' >&2; exit 1; }
  if [[ -f "$f" && "$3" == "${MOCK_BLANK_GET:-}" ]]; then jq -c 'del(.data)' "$f"; elif [[ -f "$f" ]]; then cat "$f"; fi
  exit 0 ;;
'get configmap')
  # A ConfigMap as last applied (none on a fresh namespace).
  f="$MOCK_STATE/configmap-$3.json"
  [[ ! -f "$f" ]] || cat "$f"
  exit 0 ;;
'get statefulset')
  # A StatefulSet in MOCK_STATE/statefulset-NAME.json (none by default: a fresh namespace).
  [[ "$3" != "${MOCK_FAIL_GET:-}" ]] || { echo 'Error from server (InternalError): etcdserver: request timed out' >&2; exit 1; }
  f="$MOCK_STATE/statefulset-$3.json"
  [[ ! -f "$f" ]] || cat "$f"
  exit 0 ;;
'get pvc')
  # A PVC in MOCK_STATE/pvc-NAME.json (none by default: a fresh namespace).
  [[ "$3" != "${MOCK_FAIL_GET:-}" ]] || { echo 'Error from server (InternalError): etcdserver: request timed out' >&2; exit 1; }
  f="$MOCK_STATE/pvc-$3.json"
  [[ ! -f "$f" ]] || cat "$f"
  exit 0 ;;
'get storageclass')
  # A StorageClass's volumeBindingMode in MOCK_STATE/storageclass-NAME.mode (none by default: the
  # read answers empty, so the store's Immediate-binding warning does not fire).
  [[ ! -f "$MOCK_STATE/storageclass-$3.mode" ]] || cat "$MOCK_STATE/storageclass-$3.mode"
  exit 0 ;;
'create secret')
  # create secret tls NAME -n NS --cert=F --key=F --dry-run=client -o json
  name="$4" cert='' key=''
  for a in "$@"; do case "$a" in --cert=*) cert="${a#--cert=}" ;; --key=*) key="${a#--key=}" ;; esac; done
  jq -n --arg n "$name" --arg ns "$ns" --arg c "$(base64 <"$cert" | tr -d '\n')" --arg k "$(base64 <"$key" | tr -d '\n')" \
    '{apiVersion:"v1",kind:"Secret",type:"kubernetes.io/tls",metadata:{name:$n,namespace:$ns},data:{"tls.crt":$c,"tls.key":$k}}'
  exit 0 ;;
'apply --server-side')
  doc="$(cat)"
  kind="$(printf '%s' "$doc" | jq -r '.kind | ascii_downcase')"
  name="$(printf '%s' "$doc" | jq -r .metadata.name)"
  f="$MOCK_STATE/$kind-$name.json"
  # Every apply's key list (names only), so a test can prove a Secret's keys all ride in each apply:
  # real server-side apply prunes the keys its field manager omits; this mock merges and would not.
  printf '%s %s %s\n' "$kind" "$name" "$(printf '%s' "$doc" | jq -r '(.stringData // .data // {}) | keys | join(",")')" >>"$MOCK_STATE/applies.log"
  # A ConfigMap is stored as given: every key it holds is this field manager's.
  [[ "$kind" != configmap ]] || { printf '%s' "$doc" >"$f"; exit 0; }
  # Merge stringData into existing .data (the way real server-side apply keeps foreign keys).
  # For TLS secrets, .data already contains the keys; for Opaque, we convert stringData to base64.
  # When .data becomes empty, delete the field (realistic API behavior).
  if [[ -f "$f" ]]; then
    existing="$(jq -c . "$f")"
  else
    existing='{"data":{}}'
  fi
  printf '%s' "$doc" | jq --argjson ex "$existing" '
    if .stringData then
      .data = (($ex.data // {}) + (.stringData | with_entries(.value |= @base64))) | del(.stringData)
    else
      .data = ($ex.data // {}) + (.data // {})
    end |
    if (.data // {}) == {} then del(.data) else . end' >"$f"
  exit 0 ;;
'patch secret')
  name="$3" patch=''
  # Extract the -p argument value
  args=("$@")
  for ((i = 0; i < ${#args[@]} - 1; i++)); do
    if [[ "${args[$i]}" == -p ]]; then
      patch="${args[$((i + 1))]}"
      break
    fi
  done
  f="$MOCK_STATE/secret-$name.json"
  [[ -f "$f" ]] || { printf '%s' '{"data":{}}' >"$f"; }
  # Apply merge patch: null values delete keys. Delete .data if it becomes empty.
  jq --argjson p "$patch" '
    .data = ((.data // {}) * ($p.data // {}) | with_entries(select(.value != null))) |
    if (.data // {}) == {} then del(.data) else . end' "$f" >"$f.tmp" && mv "$f.tmp" "$f"
  exit 0 ;;
'get route')
  # A Route exists when the test made $MOCK_STATE/route-NAME.exists; MOCK_FAIL_GET=route fails the read.
  [[ "${MOCK_FAIL_GET:-}" != route ]] || { echo 'Error from server (Forbidden): routes is forbidden' >&2; exit 1; }
  [[ ! -f "$MOCK_STATE/route-$3.exists" ]] || echo "route.route.openshift.io/$3"
  exit 0 ;;
'patch route')
  # The last patch of each Route, as given (a --patch-file is read, so its content is never argv).
  name="$3" patch=''
  for a in "$@"; do case "$a" in --patch-file=*) patch="$(cat "${a#--patch-file=}")" ;; esac; done
  for ((i = 0; i < $# - 1; i++)); do [[ "${args[$i]}" != -p ]] || patch="${args[$((i + 1))]}"; done
  printf '%s' "$patch" >"$MOCK_STATE/route-$name-patch.json"
  exit 0 ;;
'delete secret')
  rm -f "$MOCK_STATE/secret-$3.json"
  exit 0 ;;
'apply -k')
  cp "$3/kustomization.yaml" "$MOCK_STATE/applied-kustomization.yaml"
  exit 0 ;;
'get pods')
  # The control plane's pods: one Ready one, unless MOCK_NO_CP_POD (none ready: a rollout that never
  # came up). Only what apply_policy selects on.
  if [[ -n "${MOCK_NO_CP_POD:-}" ]]; then echo '{"items":[]}'; else
    echo '{"items":[{"metadata":{"name":"moca-control-plane-old","deletionTimestamp":"2026-12-11T00:00:00Z"},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}},{"metadata":{"name":"moca-control-plane-1"},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}}]}'
  fi
  exit 0 ;;
'exec -i')
  # A fake control plane behind `kubectl exec -i POD -c control-plane -- node -e SCRIPT`: one
  # {token, method, path[, body]} on stdin, one {status, body} out, as POLICY_REQUEST prints it. The
  # policy is MOCK_STATE/cp-policy.json (MOCK_STATE/cp-default.json until a write); the bearer must
  # be moca-mu1's SH_INSTALLER_TOKEN. Each request is logged as "POD METHOD PATH" (no token).
  # MOCK_PUT_STATUS=400: the control plane refuses the PUT's body (its own validation).
  # POST /v1/policy/dry-run answers what the PUT would, storing nothing; MOCK_DRY_STATUS=403 refuses
  # it (a widening, say), MOCK_NO_DRY_RUN=1 is a control plane before 1.55.0 (404), and
  # MOCK_NARROWED (a JSON array of {template, buildId}) is what a trust removal would make private.
  req="$(cat)"
  pod="$5"
  method="$(jq -r .method <<<"$req")" path="$(jq -r .path <<<"$req")"
  printf '%s %s %s\n' "$pod" "$method" "$path" >>"$MOCK_STATE/policy-requests.log"
  want="$(jq -r '.data.SH_INSTALLER_TOKEN // empty' "$MOCK_STATE/secret-moca-mu1.json" 2>/dev/null | base64 --decode)"
  answer() { jq -nc --argjson s "$1" --arg b "$2" '{status: $s, body: $b}'; }
  [[ -n "$want" && "$(jq -r .token <<<"$req")" == "$want" ]] || { answer 401 '{"error":"unauthorized"}'; exit 0; }
  cur="$MOCK_STATE/cp-policy.json"
  [[ -f "$cur" ]] || cur="$MOCK_STATE/cp-default.json"
  dig() { printf 'sha256:%s' "$(jq -cS . "$1" | tr -d '\n' | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)"; }
  view() { jq -c --arg d "$(dig "$1")" '{policy: ., digest: $d, record: ("sha256:" + ("e" * 64))}' "$1"; }
  case "$method" in
  GET) answer 200 "$(view "$cur")" ;;
  PUT)
    expect="${path#*expect=}"
    [[ "$path" == *expect=* ]] || expect=''
    if [[ -n "${MOCK_PUT_STATUS:-}" ]]; then
      answer "$MOCK_PUT_STATUS" '{"error":"invalid_request","message":"profiles.base.envelope.maxGuestMb must be a positive integer"}'
    elif [[ -n "$expect" && "$expect" != "$(dig "$cur")" ]]; then
      answer 409 "$(jq -nc --arg d "$(dig "$cur")" '{error: "policy_changed", message: "the policy changed since it was read: nothing written; read it again, then write", digest: $d}')"
    else
      jq -c .body <<<"$req" >"$MOCK_STATE/cp-policy.json"
      answer 200 "$(view "$MOCK_STATE/cp-policy.json")"
    fi ;;
  POST)
    expect="${path#*expect=}"
    [[ "$path" == *expect=* ]] || expect=''
    if [[ "${path%%\?*}" != /v1/policy/dry-run || -n "${MOCK_NO_DRY_RUN:-}" ]]; then
      answer 404 '{"error":"not_found","message":"no such route"}'
    elif [[ -n "${MOCK_DRY_STATUS:-}" ]]; then
      answer "$MOCK_DRY_STATUS" '{"error":"forbidden","message":"widening the template policy needs an admin named in the settings"}'
    elif [[ -n "$expect" && "$expect" != "$(dig "$cur")" ]]; then
      answer 409 '{"error":"policy_changed","message":"the policy changed since it was read"}'
    else
      jq -c .body <<<"$req" >"$MOCK_STATE/dry-body.json"
      answer 200 "$(jq -c --arg d "$(dig "$MOCK_STATE/dry-body.json")" --argjson n "${MOCK_NARROWED:-[]}" \
        '{dryRun: true, policy: ., digest: $d} + (if ($n | length) > 0 then {narrowed: $n} else {} end)' "$MOCK_STATE/dry-body.json")"
    fi ;;
  *) answer 404 '{"error":"not_found"}' ;;
  esac
  exit 0 ;;
'auth whoami')
  # The kubeconfig's user: MOCK_WHOAMI, or a cluster that does not answer (exit 1) when unset.
  [[ -n "${MOCK_WHOAMI:-}" ]] || { echo 'error: the server could not find the requested resource' >&2; exit 1; }
  printf '%s' "$MOCK_WHOAMI"
  exit 0 ;;
'rollout status')
  # MOCK_ROLLOUT_FAIL=KIND/NAME: that rollout times out.
  [[ "$3" != "${MOCK_ROLLOUT_FAIL:-}" ]] || { echo "error: timed out waiting for the condition on $3" >&2; exit 1; }
  [[ "$3" != deployment/sandbox-relay ]] || : >"$MOCK_STATE/relay-rolled"
  exit 0 ;;
esac
echo "mock kubectl: unhandled: $*" >&2
exit 1
MOCK
chmod +x "$TMP/bin/kubectl"
export PATH="$TMP/bin:$PATH"

cat >"$TMP/templates.json" <<'JSON'
[{"id":"default","worker":"sbx_default","description":"bash, git, Python 3","tools":["bash","git","python3"]},
 {"id":"py312","worker":"sbx_py312","description":"Python 3.12","tools":["python3.12"]}]
JSON
printf '%s\n' '[{"id":"default","worker":"sbx_default","description":"bash, git, Python 3","tools":["bash","git","python3"]}]' \
  >"$TMP/one.json"

base_env() {
  export SBX_NAMESPACE=moca-sbx-test SBX_ATTACH_HOST=sbx-attach.apps.example.invalid
  export SBX_EXEC_HOST=sbx-exec.apps.example.invalid SBX_IMAGE=ghcr.io/example/moca:sbx-1b
  export SBX_WORKERS='sbx_default sbx_py312'
  export SBX_API_HOST=sbx-api.apps.example.invalid SBX_GITHUB_CLIENT_ID=Iv1.example
  export SBX_ALLOWED_SUBJECTS='github:1,github:2' SBX_ADMIN_SUBJECTS='github:1'
  export SBX_TEMPLATES_FILE="$TMP/templates.json" SBX_WORKSPACE_FS_GIB=200
  # The relay's control listener is on by default (#879). The golden renders predate it and stay
  # its off form; test 19 covers the default.
  export SBX_RELEASE_CONTROL=0
  unset SBX_CLIENTS
}
run_setup() { (base_env; "$@"; bash "$SETUP") >"$TMP/out" 2>&1; }
secret_val() { jq -r --arg k "$2" '.data[$k] // empty' "$MOCK_STATE/secret-$1.json" | base64 --decode; }
has_key() { jq -e --arg k "$2" '.data // {} | has($k)' "$MOCK_STATE/secret-$1.json" >/dev/null; }
cm() { jq -r --arg k "$2" '.data[$k] // empty' "$MOCK_STATE/configmap-$1.json"; }
state_hash() { cat "$MOCK_STATE"/secret-*.json | jq -S .data | { sha256sum 2>/dev/null || shasum -a 256; }; }
K="$MOCK_STATE/applied-kustomization.yaml"
# The generated overlay as the cluster would get it: the real kustomize over the copied tree.
render() { "$REAL_KUBECTL" kustomize "$GEN" >"$TMP/render.yaml" 2>"$TMP/render.err" || { cat "$TMP/render.err" >&2; fail 'the generated overlay does not render'; }; }
# refuse_each RESET PREFIX CASE...: for each 'BAD => WANT' case, eval RESET, then run setup with
# PREFIX and BAD: it must fail with /WANT/ before applying, patching or deleting anything.
refuse_each() {
  local reset="$1" prefix="$2" r bad want
  shift 2
  for r in "$@"; do
    bad="${r%% => *}" want="${r#* => }"
    eval "$reset"
    ! run_setup eval "$prefix$bad" || fail "accepted: $bad"
    grep -Eq -- "$want" "$TMP/out" || fail "refused '$bad', but not with /$want/"
    ! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail "changed something before refusing: $bad"
  done
}
# The settings-hash annotation on one Deployment's pod template, from the rendered overlay.
pod_hash() {
  awk -v n="$1" '/^---$/ { d = 0; hit = 0 } /^kind: Deployment$/ { d = 1 } d && $1 == "name:" && $2 == n { hit = 1 }
    hit && $1 == "sbx.moca.dev/settings-hash:" { gsub(/"/, "", $2); print $2; exit }' "$TMP/render.yaml"
}

# 1. Refusals, each before anything is applied.
printf '%s\n' '[{"id":"x","worker":"sbx_other","description":"","tools":[]}]' >"$TMP/bad-worker.json"
printf '%s\n' '[{"id":"a","worker":"sbx_default","description":"","tools":[]},{"id":"a","worker":"sbx_py312","description":"","tools":[]}]' >"$TMP/bad-dup.json"
printf '%s\n' '[{"id":"a","worker":"sbx_default","description":"","tools":["bash",1]}]' >"$TMP/bad-tools.json"
printf '%s\n' '[{"id":"a","worker":"sbx_default","description":"","tools":["bash","bash"]}]' >"$TMP/bad-dup-tool.json"
printf '%s\n' '[{"id":"Bad","worker":"sbx_default","description":"","tools":[]}]' >"$TMP/bad-id.json"
printf '%s\n' '[{"id":"a","worker":"sbx_default","tools":[]}]' >"$TMP/bad-shape.json"
printf '%s\n' '[]' >"$TMP/bad-empty.json"
printf '%s\n' '[{"id":"a",' >"$TMP/bad-json.json"
printf '%s\n' '[{"id":"a","worker":"sbx_default","description":"","tools":[]},{"id":"b","worker":"sbx_default","description":"","tools":[]}]' >"$TMP/bad-two.json"
# Each refusal is `<inputs> => <what the message must say>`, so none passes for an unrelated reason.
refusals=(
  'unset SBX_NAMESPACE => SBX_NAMESPACE is required'
  'export SBX_WORKERS=sbx-dash => worker id .sbx-dash. must match'
  'export SBX_WORKERS=DIR => is reserved'
  'export SBX_WORKERS="a a" => is listed twice'
  'export SBX_WORKERS=" " => SBX_WORKERS is required.*only whitespace'
  "export SBX_WORKERS=\$'\\t\\n' => SBX_WORKERS is required.*only whitespace"
  'export SBX_EXEC_HOST=$SBX_ATTACH_HOST => SBX_ATTACH_HOST and SBX_EXEC_HOST must differ'
  'unset SBX_IMAGE => SBX_IMAGE is required'
  'export SBX_CLIENTS=alice => SBX_CLIENTS was increment 1a.*is gone'
  'unset SBX_API_HOST => SBX_API_HOST is required'
  'export SBX_API_HOST=Not_A_Host => SBX_API_HOST is required and must be a DNS name'
  'export SBX_API_HOST=$SBX_EXEC_HOST => SBX_API_HOST must differ'
  'export SBX_API_HOST=$SBX_ATTACH_HOST => SBX_API_HOST must differ'
  'unset SBX_GITHUB_CLIENT_ID => SBX_GITHUB_CLIENT_ID is required'
  'export SBX_IDENTITY_PROVIDER=saml => SBX_IDENTITY_PROVIDER must be exactly'
  'export SBX_IDENTITY_PROVIDER=oidc => SBX_OIDC_ISSUER is required with SBX_IDENTITY_PROVIDER=oidc'
  'export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid => SBX_OIDC_CLIENT_ID is required with SBX_IDENTITY_PROVIDER=oidc'
  'export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid SBX_OIDC_CLIENT_ID=abc => SBX_OIDC_REDIRECT_URI is required with SBX_IDENTITY_PROVIDER=oidc'
  'export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid SBX_OIDC_CLIENT_ID=abc SBX_OIDC_REDIRECT_URI=https://sbx-api.example.invalid/cb SBX_TRUSTED_PROXY_HOPS=one => SBX_TRUSTED_PROXY_HOPS must be a whole number'
  'export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid SBX_OIDC_CLIENT_ID=abc SBX_OIDC_REDIRECT_URI=https://sbx-api.example.invalid/cb SBX_OIDC_MAX_PENDING_PER_SOURCE=-1 => SBX_OIDC_MAX_PENDING_PER_SOURCE must be a whole number'
  'unset SBX_ALLOWED_SUBJECTS => SBX_ALLOWED_SUBJECTS is required'
  'export SBX_ALLOWED_SUBJECTS=alice => SBX_ALLOWED_SUBJECTS is required'
  'export SBX_ALLOWED_SUBJECTS="github:1, github:2" => SBX_ALLOWED_SUBJECTS is required'
  'export SBX_ALLOWED_SUBJECTS="oidc:bad sub" => SBX_ALLOWED_SUBJECTS is required'
  'export SBX_ALLOWED_SUBJECTS=oidc: => SBX_ALLOWED_SUBJECTS is required'
  'export SBX_ADMIN_SUBJECTS=oidc:ok+but,bad:form => SBX_ADMIN_SUBJECTS must be'
  'export SBX_ADMIN_SUBJECTS=github:x => SBX_ADMIN_SUBJECTS must be'
  'unset SBX_WORKSPACE_FS_GIB => SBX_WORKSPACE_FS_GIB must be a positive whole number'
  'export SBX_WORKSPACE_FS_GIB=10 => exceeds 80% of SBX_WORKSPACE_FS_GIB'
  'export SBX_LIFETIME_DAYS=31 => SBX_LIFETIME_DAYS must be'
  'export SBX_LIFETIME_DAYS=0 => SBX_LIFETIME_DAYS must be'
  'export SBX_MAX_LIFETIME_DAYS=31 => SBX_MAX_LIFETIME_DAYS must be'
  'export SBX_MAX_LIFETIME_DAYS=0 => SBX_MAX_LIFETIME_DAYS must be'
  'export SBX_LIFETIME_DAYS=10 SBX_MAX_LIFETIME_DAYS=5 => SBX_LIFETIME_DAYS must not exceed SBX_MAX_LIFETIME_DAYS'
  'export SBX_LOWER_WORKSPACE_IDLE=yes => SBX_LOWER_WORKSPACE_IDLE must be unset or 1'
  'export SBX_MAX_LIFETIME_DAYS=of => SBX_MAX_LIFETIME_DAYS must be a whole number of days, 1-30, or off'
  'export SBX_MAX_TOTAL=0 => SBX_MAX_TOTAL must be a positive whole number'
  'export SBX_MAX_PER_SUBJECT=x => SBX_MAX_PER_SUBJECT must be a positive whole number'
  'export SBX_TOKEN_TTL_MINUTES=4 => SBX_TOKEN_TTL_MINUTES must be a whole number of minutes, 5-60'
  'export SBX_TOKEN_TTL_MINUTES=61 => SBX_TOKEN_TTL_MINUTES must be'
  'export SBX_TOKEN_TTL_MINUTES=15m => SBX_TOKEN_TTL_MINUTES must be'
  'export SBX_RETENTION_DAYS=0 => SBX_RETENTION_DAYS must be a whole number of days, 1-90'
  'export SBX_RETENTION_DAYS=91 => SBX_RETENTION_DAYS must be'
  'export SBX_MAX_INFLIGHT=0 => SBX_MAX_INFLIGHT must be 1-8'
  'export SBX_MAX_CONCURRENT_CREATES=0 => SBX_MAX_CONCURRENT_CREATES must be a positive whole number'
  'export SBX_MAX_CONCURRENT_CREATES=8x => SBX_MAX_CONCURRENT_CREATES must be'
  'export SBX_MAX_INFLIGHT=9 => SBX_MAX_INFLIGHT must be 1-8'
  'export SBX_MODES_ALLOWED=per-exec,bogus => SBX_MODES_ALLOWED must be a comma list of per-exec, lease and lease\+processes'
  'export SBX_MODES_ALLOWED="per-exec, lease" => SBX_MODES_ALLOWED must be a comma list'
  'export SBX_MODES_ALLOWED=per-exec, => SBX_MODES_ALLOWED must be a comma list'
  'export SBX_MODES_ALLOWED=LEASE => SBX_MODES_ALLOWED must be a comma list'
  'export SBX_IDLE_CEILING_S=20 => SBX_IDLE_CEILING_S must be a whole number of seconds, 300-86400'
  'export SBX_IDLE_CEILING_S=299 => SBX_IDLE_CEILING_S must be a whole number of seconds, 300-86400'
  'export SBX_IDLE_CEILING_S=30m => SBX_IDLE_CEILING_S must be'
  'export SBX_IDLE_CEILING_S=1000000 => SBX_IDLE_CEILING_S must be'
  'export SBX_IDLE_CEILING_S=86401 => SBX_IDLE_CEILING_S must be a whole number of seconds, 300-86400'
  'export SBX_LEASE_CACHE_DROP_S=-1 => SBX_LEASE_CACHE_DROP_S must be a whole number of seconds, 0 \(off\) to 86400'
  'export SBX_LEASE_CACHE_DROP_S=30s => SBX_LEASE_CACHE_DROP_S must be'
  'export SBX_LEASE_CACHE_DROP_S=1.5 => SBX_LEASE_CACHE_DROP_S must be'
  'export SBX_LEASE_CACHE_DROP_S=030 => SBX_LEASE_CACHE_DROP_S must be'
  'export SBX_LEASE_CACHE_DROP_S=86401 => SBX_LEASE_CACHE_DROP_S must be a whole number of seconds, 0 \(off\) to 86400'
  'export SBX_LEASE_CACHE_DROP_CEILING_S=29 => SBX_LEASE_CACHE_DROP_CEILING_S must be a whole number of seconds, 30-86400'
  'export SBX_LEASE_CACHE_DROP_CEILING_S=0 => SBX_LEASE_CACHE_DROP_CEILING_S must be'
  'export SBX_LEASE_CACHE_DROP_CEILING_S=060 => SBX_LEASE_CACHE_DROP_CEILING_S must be'
  'export SBX_LEASE_CACHE_DROP_CEILING_S=30m => SBX_LEASE_CACHE_DROP_CEILING_S must be'
  'export SBX_LEASE_CACHE_DROP_CEILING_S=86401 => SBX_LEASE_CACHE_DROP_CEILING_S must be a whole number of seconds, 30-86400'
  'export SBX_LEASE_FPR_ORDER=11 => SBX_LEASE_FPR_ORDER must be a page order from 0 to 10, or kernel'
  'export SBX_LEASE_FPR_ORDER=-1 => SBX_LEASE_FPR_ORDER must be'
  'export SBX_LEASE_FPR_ORDER=04 => SBX_LEASE_FPR_ORDER must be'
  'export SBX_LEASE_FPR_ORDER=4.5 => SBX_LEASE_FPR_ORDER must be'
  'export SBX_LEASE_FPR_ORDER=Kernel => SBX_LEASE_FPR_ORDER must be'
  'export SBX_LEASE_HINTS=On => SBX_LEASE_HINTS must be off, shadow or on'
  'export SBX_LEASE_HINTS=1 => SBX_LEASE_HINTS must be off, shadow or on'
  'export SBX_LEASE_TIMING=waiting:120 => SBX_LEASE_TIMING must be after_turn:<s> or after_turn:off'
  'export SBX_LEASE_TIMING=after_turn:0 => SBX_LEASE_TIMING must be'
  'export SBX_LEASE_TIMING=after_turn:86401 => SBX_LEASE_TIMING must be'
  'export SBX_LEASE_TIMING=after_turn:60, => SBX_LEASE_TIMING must be'
  'export SBX_LEASE_TIMING=after_turn:60,after_turn:61 => SBX_LEASE_TIMING must be'
  'export SBX_LEASE_TIMING=after_turn:60,in_turn:off => SBX_LEASE_TIMING must be'
  'export SBX_LEASE_TIMING=after_turn:60,idle:30 => SBX_LEASE_TIMING must be'
  'export SBX_LEASE_TIMING=after_turn:60\;waiting:120 => SBX_LEASE_TIMING must be'
  'export SBX_LEASE_TIMING=after_turn=60 => SBX_LEASE_TIMING must be'
  'export SBX_MODES_ALLOWED=per-exec,lease SBX_IDLE_CEILING_S=3600 SBX_JANITOR_WAIT_MINUTES=60 => SBX_JANITOR_WAIT_MINUTES \(3600 s\) must exceed the token lifetime plus the 30 s leeway plus SBX_IDLE_CEILING_S \(4530 s\) when a lease mode is allowed'
  'export SBX_MODES_ALLOWED=lease+processes SBX_IDLE_CEILING_S=2700 SBX_JANITOR_WAIT_MINUTES=60 => SBX_JANITOR_WAIT_MINUTES \(3600 s\) must exceed .* \(3630 s\)'
  'export SBX_TOKEN_TTL_MINUTES=60 SBX_JANITOR_WAIT_MINUTES=61 => SBX_JANITOR_WAIT_MINUTES \(3660 s\) must exceed .* \(5430 s\)'
  'export SBX_WORKSPACE_IMAGE_MB=-1 => SBX_WORKSPACE_IMAGE_MB must be a positive whole number'
  "export SBX_WORKSPACE_IMAGE_MB=65537 => SBX_WORKSPACE_IMAGE_MB \\(65537\\) is larger than the largest workspace drive a snapshot can have \\(65536 MiB, deploy/microvm/build-snapshot.sh --workspace-mb\\)"
  'export SBX_WORKSPACE_IMAGE_MB=2049 SBX_WORKSPACE_FS_GIB=10 => SBX_MAX_TOTAL \(.*\) x SBX_WORKSPACE_IMAGE_MB \(2049\) exceeds 80% of SBX_WORKSPACE_FS_GIB'
  'export SBX_WORKSPACE_IMAGE_MB=4096 SBX_WORKSPACE_FS_GIB=10 => SBX_MAX_TOTAL \(.*\) x SBX_WORKSPACE_IMAGE_MB \(4096\) exceeds 80% of SBX_WORKSPACE_FS_GIB'
  'export SBX_MAX_TOTAL=999999999 SBX_WORKSPACE_IMAGE_MB=999999999 SBX_WORKSPACE_FS_GIB=999999999 => SBX_MAX_TOTAL must be'
  'export SBX_MAX_TOTAL=1 SBX_WORKSPACE_IMAGE_MB=999999999 SBX_WORKSPACE_FS_GIB=999999999 => SBX_WORKSPACE_IMAGE_MB must be'
  'export SBX_MAX_PER_SUBJECT=999999999 => SBX_MAX_PER_SUBJECT must be'
  'export SBX_MAX_TOTAL=1000000 => SBX_MAX_TOTAL must be'
  'export SBX_STORAGE_CLASS=Not_A_Class => SBX_STORAGE_CLASS must be a storage class name'
  'export SBX_TEMPLATE_STORAGE_CLASS=metro-class => SBX_TEMPLATE_STORAGE_CLASS needs SBX_TEMPLATE_STORE=1'
  'export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS=kvm SBX_TEMPLATE_STORAGE_CLASS=Not_A_Class => SBX_TEMPLATE_STORAGE_CLASS must be a storage class name'
  'unset SBX_TEMPLATES_FILE => SBX_TEMPLATES_FILE is required'
  "export SBX_TEMPLATES_FILE=\$TMP/bad-worker.json => template worker 'sbx_other' is not in SBX_WORKERS"
  'export SBX_TEMPLATES_FILE=$TMP/bad-two.json => serves two templates'
  'export SBX_TEMPLATES_FILE=$TMP/bad-dup.json => is not a non-empty list'
  'export SBX_TEMPLATES_FILE=$TMP/bad-tools.json => is not a non-empty list'
  'export SBX_TEMPLATES_FILE=$TMP/bad-dup-tool.json => is not a non-empty list'
  'export SBX_TEMPLATES_FILE=$TMP/bad-id.json => is not a non-empty list'
  'export SBX_TEMPLATES_FILE=$TMP/bad-shape.json => is not a non-empty list'
  'export SBX_TEMPLATES_FILE=$TMP/bad-empty.json => is not a non-empty list'
  'export SBX_TEMPLATES_FILE=$TMP/bad-json.json => is not a non-empty list'
  'export SBX_API_TLS_CERT=$TMP/templates.json => SBX_API_TLS_CERT and SBX_API_TLS_KEY must both'
  'export SBX_JANITOR_WAIT_MINUTES=x => SBX_JANITOR_WAIT_MINUTES must be a positive whole number of minutes'
  'export SBX_JANITOR_WAIT_MINUTES=0 => SBX_JANITOR_WAIT_MINUTES must be a positive whole number of minutes'
  'export SBX_JANITOR_WAIT_MINUTES=15 => SBX_JANITOR_WAIT_MINUTES \(900 s\) must exceed the token lifetime plus the 30 s leeway \(930 s\)'
  'export SBX_TOKEN_TTL_MINUTES=60 SBX_JANITOR_WAIT_MINUTES=60 => SBX_JANITOR_WAIT_MINUTES \(3600 s\) must exceed the token lifetime plus the 30 s leeway \(3630 s\)'
  'export SBX_API_CA_FILE=$TMP/nonexistent.crt => SBX_API_CA_FILE must name a readable PEM certificate'
  'export SBX_API_CA_FILE=$TMP/templates.json => SBX_API_CA_FILE must name a readable PEM certificate'
)
refuse_each ': >"$MOCK_LOG"' '' "${refusals[@]}"
pass 'refuses missing or malformed inputs before applying anything, each saying why'

# #907: a restored guest cannot mount a workspace image larger than its snapshot's drive, which
# deploy/microvm/build-snapshot.sh --workspace-mb sizes (default 2048) and records as workspace_mb.
# install-host.sh sets each worker's SH_WORKSPACE_IMAGE_MB from its snapshot's record, 2048 for a
# snapshot without one (built when the drive was a fixed 2 GiB); setup.sh, which sees no snapshot, only
# bounds SBX_WORKSPACE_IMAGE_MB (its disk check's per-sandbox size) by build-snapshot.sh's largest drive. Changing one without the others fails here.
BS="$SRC/deploy/microvm/build-snapshot.sh"
ws_default="$(sed -n 's/^WORKSPACE_MB=\([0-9]*\)$/\1/p' "$BS")"
ws_max="$(sed -n 's/^WORKSPACE_MB_MAX=\([0-9]*\)$/\1/p' "$BS")"
[[ "$ws_default" == 2048 ]] ||
  fail "build-snapshot.sh's default workspace drive is '$ws_default' MiB, not the 2048 MiB (2 GiB) of every snapshot built before --workspace-mb"
[[ "$(sed -n 's/^LEGACY_WORKSPACE_MB=\([0-9]*\)$/\1/p' "$SRC/deploy/sbx/install-host.sh")" == "$ws_default" ]] ||
  fail "install-host.sh's LEGACY_WORKSPACE_MB is not build-snapshot.sh's default $ws_default MiB drive"
[[ -n "$ws_max" && "$(sed -n 's/^SNAPSHOT_WORKSPACE_MAX_MB=\([0-9]*\)$/\1/p' "$SRC/deploy/sbx/setup.sh")" == "$ws_max" ]] ||
  fail "setup.sh's SNAPSHOT_WORKSPACE_MAX_MB is not build-snapshot.sh's WORKSPACE_MB_MAX ($ws_max)"
[[ "$(sed -n 's/.*SBX_WORKSPACE_IMAGE_MB:=\([0-9]*\).*/\1/p' "$SRC/deploy/sbx/setup.sh")" == "$ws_default" ]] ||
  fail "setup.sh's default SBX_WORKSPACE_IMAGE_MB is not build-snapshot.sh's default $ws_default MiB drive"
! grep -q '^SNAPSHOT_WORKSPACE_MB=' "$SRC/deploy/sbx/setup.sh" "$SRC/deploy/sbx/install-host.sh" ||
  fail 'a fixed SNAPSHOT_WORKSPACE_MB cap is back in setup.sh or install-host.sh'
pass "the workspace drive: build-snapshot.sh's default $ws_default MiB is setup.sh's default and install-host.sh's for an unrecorded snapshot; setup.sh's cap is build-snapshot.sh's $ws_max MiB maximum (#907)"

# An openssl without Ed25519 (LibreSSL, OpenSSL < 1.1.1) is refused before anything is applied.
mkdir -p "$TMP/oldssl"
REAL_OPENSSL="$(command -v openssl)"
printf '#!/usr/bin/env bash\n[[ "$1" == genpkey ]] && { echo "unknown algorithm" >&2; exit 1; }\nexec %q "$@"\n' "$REAL_OPENSSL" >"$TMP/oldssl/openssl"
chmod +x "$TMP/oldssl/openssl"
: >"$MOCK_LOG"
! run_setup export PATH="$TMP/oldssl:$PATH" || fail 'ran with an openssl that cannot make Ed25519 keys'
grep -q 'cannot make Ed25519 keys' "$TMP/out" || fail 'the Ed25519 refusal does not say why'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'changed something before refusing the openssl'
pass 'refuses an openssl without Ed25519 before applying anything'

: >"$MOCK_LOG"
! run_setup export MOCK_NO_NAMESPACE=moca-sbx-test || fail 'ran against a missing namespace'
grep -q 'must already exist' "$TMP/out" || fail 'the missing-namespace refusal does not say why'
pass 'refuses a namespace that does not exist (never creates one)'

# 1a. Seed moca-relay-sandbox-tokens with no .data field (empty Secret from server).
printf '%s\n' '{"apiVersion":"v1","kind":"Secret","metadata":{"name":"moca-relay-sandbox-tokens"}}' \
  >"$MOCK_STATE/secret-moca-relay-sandbox-tokens.json"
run_setup true || fail 'first run with empty worker-token Secret failed'
[[ "$(secret_val moca-relay-sandbox-tokens sbx_default)" =~ ^[0-9a-f]{64}$ ]] || fail 'no token for sbx_default after empty seed'
[[ "$(secret_val moca-relay-sandbox-tokens sbx_py312)" =~ ^[0-9a-f]{64}$ ]] || fail 'no token for sbx_py312 after empty seed'
pass 'succeeds with an empty worker-token Secret (no .data field)'

# 2. A first run.
: >"$MOCK_LOG"
run_setup true || fail 'first run failed'
for s in moca-redis moca-relay moca-relay-sandbox-tokens moca-mu1 sbx-token-keys moca-relay-tls sbx-exec-tls; do
  [[ -f "$MOCK_STATE/secret-$s.json" ]] || fail "no Secret $s"
done
for c in moca-settings sbx-settings; do [[ -f "$MOCK_STATE/configmap-$c.json" ]] || fail "no ConfigMap $c"; done
[[ ! -f "$MOCK_STATE/secret-sbx-relay-clients.json" && ! -f "$MOCK_STATE/secret-sbx-relay-client-keys.json" ]] ||
  fail 'a 1a client-token Secret was created'
[[ ! -d "$GEN/clients" ]] || fail 'a 1a client bundle was written'
[[ "$(secret_val moca-relay-sandbox-tokens sbx_default)" =~ ^[0-9a-f]{64}$ ]] || fail 'no worker token for sbx_default'
[[ "$(secret_val moca-relay SH_RELAY_TOKEN)" =~ ^[0-9a-f]{64}$ ]] || fail 'no SH_RELAY_TOKEN'
! has_key moca-relay MOCA_RELAY_EXEC_TOKEN || fail 'minted a harness exec token (SBX0 1b has none)'
pass 'creates every Secret and ConfigMap, one worker token per worker, no exec or client tokens'

# Redis refuses writes past 200 MB (under its container's 256 MiB) instead of being OOM-killed, and
# evicts nothing: every session and sandbox record is in it.
RC="$(secret_val moca-redis redis.conf)"
grep -qx 'maxmemory 200mb' <<<"$RC" && grep -qx 'maxmemory-policy noeviction' <<<"$RC" ||
  fail "redis.conf has no 200mb noeviction limit: $(grep -v requirepass <<<"$RC")"
grep -qx 'appendonly yes' <<<"$RC" && grep -qx 'dir /data' <<<"$RC" || fail 'redis.conf lost its persistence lines'
pass 'redis.conf caps Redis at 200mb with noeviction'

priv="$(secret_val moca-mu1 SH_SESSION_TOKEN_PRIVATE_KEY)"
[[ "$priv" =~ ^[A-Za-z0-9+/]+=*$ ]] || fail 'no signing key, or not one line of base64'
keyset="$(secret_val sbx-token-keys PUBLIC_KEYS)"
[[ "$keyset" =~ ^[0-9a-f]{16}:[A-Za-z0-9+/]+=*$ ]] || fail "keyset is not <kid>:<spki>: $keyset"
kid="$(printf '%s' "${keyset#*:}" | base64 --decode | openssl dgst -sha256 -hex | awk '{print $NF}' | cut -c1-16)"
[[ "${keyset%%:*}" == "$kid" ]] || fail 'the kid is not derived from the key (sha256 of the SPKI, 16 hex)'
printf '%s' "$priv" | base64 --decode >"$TMP/k.der"
[[ "$(openssl pkey -inform DER -in "$TMP/k.der" -pubout -outform DER | head -c 12 | od -An -tx1 | tr -d ' \n')" == 302a300506032b6570032100 ]] ||
  fail 'the signing key is not a PKCS#8 Ed25519 key'
pubkey="$(openssl pkey -inform DER -in "$TMP/k.der" -pubout -outform DER | base64 | tr -d '\n')"
rm -f "$TMP/k.der"
[[ "${keyset#*:}" == "$pubkey" ]] || fail 'the public key does not match the signing key'
! grep -qF "$priv" "$MOCK_LOG" "$TMP/out" || fail 'the signing key reached argv or the log'
pass 'generates one Ed25519 signing key and publishes its kid:SPKI keyset'

# The key pair and the issuer through the real code: the control plane's makeSigner mints a sandbox
# token, and the relay's verifier, built from the keyset and sbx-settings' issuer, accepts it. Needs
# node and the workspace (pnpm install); without them the openssl checks above still hold. CI runs
# this file from the check job with MOCA_REQUIRE_WORKSPACE=1, where a missing workspace is a FAILURE:
# skipped silently, the round-trip would stop being enforced.
if command -v node >/dev/null && [[ -x "$SRC/packages/sandbox-relay/node_modules/.bin/tsx" ]]; then
  (
    cd "$SRC/packages/sandbox-relay"
    ISSUER="$(cm sbx-settings SH_SANDBOX_TOKEN_ISSUER)"
    export KEYSET="$keyset" ISSUER
    printf '%s' "$priv" | node --import tsx --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { makeSigner, mintSandboxToken, parseKeyset } from "@moca/control-plane";
      import { makeSandboxTokenVerifier } from "./src/sandbox-auth.ts";
      const signer = makeSigner(readFileSync(0, "utf8"));
      if (!parseKeyset(process.env.KEYSET).has(signer.kid)) throw new Error("keyset lacks the signer kid");
      const now = Math.floor(Date.now() / 1000);
      const { token } = mintSandboxToken(signer, { sub: "github:1", tenant: "github:1", sbx: "s1", wrk: "sbx_default",
        wsk: "s1", ttlSeconds: 60, notAfter: now + 3600, iss: process.env.ISSUER, now });
      const verify = makeSandboxTokenVerifier({ SH_SANDBOX_TOKEN_PUBLIC_KEYS: process.env.KEYSET,
        SH_SANDBOX_TOKEN_ISSUER: process.env.ISSUER });
      if (!verify(token).claims) throw new Error("the relay refused the token: " + verify(token).reason);'
  ) >"$TMP/node.out" 2>&1 || { cat "$TMP/node.out" >&2; fail 'the generated key pair does not round-trip through makeSigner and the relay verifier'; }
  pass 'a token minted with the generated key verifies at the relay with the published keyset and issuer'
elif [[ "${MOCA_REQUIRE_WORKSPACE:-}" == 1 ]]; then
  fail "MOCA_REQUIRE_WORKSPACE=1, but node or packages/sandbox-relay's tsx is missing (pnpm install)"
else
  echo "SKIP: the makeSigner/relay round-trip needs node and the workspace (pnpm install)"
fi

[[ "$(cm sbx-settings SH_SANDBOX_EXEC_ENDPOINT)" == 'sbx-exec.apps.example.invalid:443' ]] || fail 'exec endpoint'
[[ "$(cm sbx-settings SH_SANDBOX_LIFETIME_SECONDS)" == 604800 ]] || fail 'lifetime'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 2592000 ]] || fail 'maximum lifetime (30 d)'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_PER_SUBJECT)" == 3 && "$(cm sbx-settings SH_SANDBOX_MAX_TOTAL)" == 40 ]] || fail 'quotas'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_INFLIGHT)" == 2 ]] || fail 'in-flight cap'
[[ -z "$(cm sbx-settings SH_SANDBOX_MAX_CONCURRENT_CREATES)" ]] || fail 'the create bound is written with SBX_MAX_CONCURRENT_CREATES unset'
[[ "$(cm sbx-settings SH_SANDBOX_MODES_ALLOWED)" == per-exec,lease,lease+processes ]] || fail 'levels 1 and 2 are not allowed by default (SH_SANDBOX_MODES_ALLOWED, #844)'
[[ "$(cm sbx-settings SH_SANDBOX_IDLE_CEILING_S)" == 1800 ]] || fail 'idle ceiling default (1800 s)'
[[ "$(cm sbx-settings SH_SANDBOX_CACHE_DROP_CEILING_S)" == 1800 ]] || fail 'cache drop ceiling default (1800 s)'
[[ "$(cm sbx-settings SH_SANDBOX_TOKEN_TTL_SECONDS)" == 900 ]] || fail 'token TTL default (15 min)'
[[ "$(cm sbx-settings SH_SANDBOX_RETENTION_SECONDS)" == 1209600 ]] || fail 'retention default (14 d)'
[[ "$(cm sbx-settings SH_SANDBOX_TOKEN_ISSUER)" == sbx-control-plane ]] || fail 'issuer'
[[ "$(cm sbx-settings SH_ALLOWED_SUBJECTS)" == 'github:1,github:2' ]] || fail 'allowed subjects'
cm sbx-settings SH_SANDBOX_TEMPLATES | jq -e 'length == 2 and .[1].worker == "sbx_py312"' >/dev/null || fail 'templates'
cm sbx-settings SH_SANDBOX_EXEC_CA | grep -q 'BEGIN CERTIFICATE' || fail 'the self-signed exec CA is not advertised'
[[ "$(cm moca-settings SH_GITHUB_CLIENT_ID)" == Iv1.example ]] || fail 'client id'
# A GitHub deployment's settings stay byte-identical (#937 writes the hop count and the OIDC bound
# only with oidc; the per-source bound is the OIDC login start's), so its settings hash does not move.
jq -e '.data | (has("SH_TRUSTED_PROXY_HOPS") or has("SH_OIDC_MAX_PENDING_PER_SOURCE")) | not' "$MOCK_STATE/configmap-moca-settings.json" >/dev/null ||
  fail 'a github deployment must not write SH_TRUSTED_PROXY_HOPS or SH_OIDC_MAX_PENDING_PER_SOURCE'
! grep -q 'is set but ignored: the identity provider is github' "$TMP/out" || fail 'a github run with neither knob set warns about them'
[[ "$(cm moca-settings SH_ADMIN_SUBJECTS)" == github:1 ]] || fail 'admin subjects'
jq -e '.data | has("SH_API_TOKEN_TTL_SECONDS") and has("SH_SESSION_TOKEN_TTL_SECONDS")' \
  "$MOCK_STATE/configmap-moca-settings.json" >/dev/null || fail 'moca-settings lacks the token TTL keys the base reads'
pass 'writes moca-settings and sbx-settings, advertising the self-signed exec CA'

grep -qx 'namespace: moca-sbx-test' "$K" || fail 'generated overlay has the wrong namespace'
grep -q 'value: sbx-attach.apps.example.invalid' "$K" || fail 'attach Route host not set'
grep -q 'value: sbx-exec.apps.example.invalid' "$K" || fail 'exec Route host not set'
grep -q 'value: sbx-api.apps.example.invalid' "$K" || fail 'API Route host not set'
grep -q 'newName: ghcr.io/example/moca' "$K" && grep -q 'newTag: sbx-1b' "$K" || fail 'image not set'
! grep -q 'client-tokens-hash' "$K" || fail 'the 1a client-tokens hash is still stamped'
render
grep -q 'host: sbx-api.apps.example.invalid' "$TMP/render.yaml" || fail 'the rendered API Route has the placeholder host'
cp_hash="$(pod_hash moca-control-plane)" relay_hash="$(pod_hash sandbox-relay)"
[[ "$cp_hash" =~ ^[0-9a-f]{16}$ && "$relay_hash" =~ ^[0-9a-f]{16}$ && "$relay_hash" != "$cp_hash" ]] ||
  fail "want a settings hash on each pod template, each its own: control plane '$cp_hash', relay '$relay_hash'"
pass 'applies an overlay that renders with the namespace, three hosts, the image and a settings hash on each pod'

W="$GEN/workers/sbx_py312"
grep -qx 'RELAY_ADDR=sbx-attach.apps.example.invalid:443' "$W/worker.env" || fail 'worker bundle RELAY_ADDR'
grep -qx 'RELAY_TLS=true' "$W/worker.env" || fail 'worker bundle RELAY_TLS'
grep -qx "SANDBOX_TOKEN=$(secret_val moca-relay-sandbox-tokens sbx_py312)" "$W/worker.env" || fail 'worker bundle token'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$W/worker.env" || fail 'worker bundle idle is not the maximum lifetime + 2 days'
grep -qx 'SH_WORKSPACE_IMAGE_MB=2048' "$W/worker.env" || fail 'worker bundle image size'
grep -qx 'SH_LEASE_IDLE_CEILING_S=1800' "$W/worker.env" || fail 'worker bundle idle ceiling is not the default 1800'
grep -qx 'SH_LEASE_CACHE_DROP_S=30' "$W/worker.env" || fail 'worker bundle cache drop is not the default 30'
grep -qx 'SH_LEASE_CACHE_DROP_CEILING_S=1800' "$W/worker.env" || fail 'worker bundle cache drop ceiling is not the default 1800'
grep -qx 'SH_LEASE_FPR_ORDER=4' "$W/worker.env" || fail 'worker bundle page order is not the default 4'
! grep -q '^SH_LEASE_HINTS=' "$W/worker.env" || fail 'a worker bundle with lease hints off carries SH_LEASE_HINTS'
[[ -f "$W/relay-ca.crt" ]] || fail 'self-signed attach certificate not shipped in the worker bundle'
[[ "$(stat -c %a "$W/worker.env" 2>/dev/null || stat -f %Lp "$W/worker.env")" == 600 ]] || fail 'worker.env is not 0600'
pass 'writes 0600 worker bundles in the P6.2 format, with the idle derived from the lifetime and the image size'

# 2a. The janitor's token (spec §8.1): in moca-mu1 beside the signing key, in EVERY apply of that
# Secret (one field manager: an apply that omitted it would prune it), and bundled for the host in
# its own 0600 file -- never in janitor.env.
jtok="$(secret_val moca-mu1 SH_JANITOR_TOKEN)"
[[ "$jtok" =~ ^[0-9a-f]{64}$ ]] || fail 'no 64-hex SH_JANITOR_TOKEN in moca-mu1'
mu1_applies="$(grep '^secret moca-mu1 ' "$MOCK_STATE/applies.log")"
[[ -n "$mu1_applies" ]] || fail 'moca-mu1 was never applied'
! grep -vx 'secret moca-mu1 SH_INSTALLER_TOKEN,SH_JANITOR_TOKEN,SH_SESSION_TOKEN_PRIVATE_KEY' <<<"$mu1_applies" ||
  fail "an apply of moca-mu1 omits a key (server-side apply would prune it): $(sort -u <<<"$mu1_applies")"
# The installer token (SH_INSTALLER_TOKEN): generated once like the janitor's, in every apply,
# 64 hex, and NEVER written into any bundle or file outside the Secret -- it is the operator's.
itok="$(secret_val moca-mu1 SH_INSTALLER_TOKEN)"
[[ "$itok" =~ ^[0-9a-f]{64}$ ]] || fail 'no 64-hex SH_INSTALLER_TOKEN in moca-mu1'
! find "$GEN" -type f -exec grep -lF "$itok" {} + 2>/dev/null | grep -q . ||
  fail 'the installer token leaked into a generated bundle or file'
JB="$GEN/janitor"
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
[[ -f "$JB/janitor.env" && -f "$JB/janitor.token" ]] || fail 'no janitor bundle (janitor.env + janitor.token)'
[[ "$(mode "$JB/janitor.env")" == 600 && "$(mode "$JB/janitor.token")" == 600 && "$(mode "$JB")" == 700 ]] ||
  fail "janitor bundle modes: dir $(mode "$JB"), env $(mode "$JB/janitor.env"), token $(mode "$JB/janitor.token")"
[[ "$(cat "$JB/janitor.token")" == "$jtok" && "$(wc -c <"$JB/janitor.token" | tr -d ' ')" == 64 ]] ||
  fail 'janitor.token is not exactly the Secret value (no newline)'
[[ "$(cat "$JB/janitor.env")" == $'SBX_API_URL=https://sbx-api.apps.example.invalid\nSBX_JANITOR_AGE=3600' ]] ||
  fail "janitor.env is not the API URL and the default wait (60 min at a 15 min TTL): $(cat "$JB/janitor.env")"
! grep -qF "$jtok" "$JB/janitor.env" || fail 'the janitor token is in janitor.env'
[[ ! -e "$JB/api-ca.crt" ]] || fail 'an API CA was bundled although SBX_API_CA_FILE is unset'
pass 'generates the janitor token in every moca-mu1 apply, and a 0600 janitor bundle with the token in its own file'

# 3. No token or key value ever reached argv or the log.
for v in "$(secret_val moca-relay-sandbox-tokens sbx_default)" "$(secret_val moca-relay SH_RELAY_TOKEN)" \
  "$(secret_val moca-redis REDIS_PASSWORD)" "$priv" "$jtok"; do
  ! grep -qF "$v" "$MOCK_LOG" || fail 'a token value appears in kubectl argv'
  ! grep -qF "$v" "$TMP/out" || fail 'a token value appears in the log'
done
pass 'no token or key reaches argv or the log'

# 4. Idempotent: a re-run keeps every token and key, and the settings hash.
before="$(state_hash)"
run_setup true || fail 'second run failed'
[[ "$before" == "$(state_hash)" ]] || fail 'a re-run changed a Secret value'
[[ "$(secret_val moca-mu1 SH_SESSION_TOKEN_PRIVATE_KEY)" == "$priv" ]] || fail 'a re-run rotated the signing key'
[[ "$(secret_val moca-mu1 SH_JANITOR_TOKEN)" == "$jtok" && "$(cat "$GEN/janitor/janitor.token")" == "$jtok" ]] ||
  fail 'a re-run rotated the janitor token'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" && "$(pod_hash sandbox-relay)" == "$relay_hash" ]] ||
  fail 'a settings hash moved on a re-run with the same inputs'
pass 'a re-run keeps every token, password, key and certificate, and the settings hash'

# 4'. Rotating the installer token (delete the key, re-run) rolls the control plane (#939): it reads
# the token once at start, so the settings hash must move with it, and only the control plane's.
jq 'del(.data.SH_INSTALLER_TOKEN)' "$MOCK_STATE/secret-moca-mu1.json" >"$TMP/mu1" && mv "$TMP/mu1" "$MOCK_STATE/secret-moca-mu1.json"
run_setup true || fail 'the rotation run failed'
itok2="$(secret_val moca-mu1 SH_INSTALLER_TOKEN)"
[[ "$itok2" =~ ^[0-9a-f]{64}$ && "$itok2" != "$itok" ]] || fail 'deleting SH_INSTALLER_TOKEN did not rotate it'
! grep -qF "$itok2" "$TMP/out" "$MOCK_LOG" || fail 'the new installer token reached the log or argv'
render
rot_hash="$(pod_hash moca-control-plane)"
[[ "$rot_hash" != "$cp_hash" ]] || fail 'a rotated installer token did not move the settings hash, so the control plane keeps the old one'
[[ "$(pod_hash sandbox-relay)" == "$relay_hash" ]] || fail 'a rotated installer token rolled the relay, which never reads it'
run_setup true || fail 're-run after the rotation failed'
render
[[ "$(pod_hash moca-control-plane)" == "$rot_hash" ]] || fail 'the settings hash moved on a re-run with an unchanged installer token'
cp_hash="$rot_hash" itok="$itok2" before="$(state_hash)"
pass "a rotated installer token moves the control plane's settings hash (and not the relay's); an unchanged one keeps it"

# 4a. A list separated by newlines or tabs is the same list: nothing is revoked, nothing rotates.
: >"$MOCK_LOG"
run_setup export SBX_WORKERS=$'sbx_default\n\tsbx_py312' || fail 'newline-separated run failed'
[[ "$before" == "$(state_hash)" ]] || fail 'a newline/tab-separated list changed or revoked a token'
! grep -q 'kubectl patch secret' "$MOCK_LOG" || fail 'a newline/tab-separated list revoked something'
grep -qx "SANDBOX_TOKEN=$(secret_val moca-relay-sandbox-tokens sbx_default)" "$GEN/workers/sbx_default/worker.env" ||
  fail 'the sbx_default bundle lost its token'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'the settings hash moved with only the list separators'
pass 'a newline- or tab-separated SBX_WORKERS keeps every token, and the settings hash is stable'

# 4b. The default lifetime within the maximum touches no host: the workers' idle follows the maximum.
: >"$MOCK_LOG"
run_setup export SBX_LIFETIME_DAYS=10 || fail 'a default-lifetime change within the maximum was refused'
! grep -q 'WARNING: SH_WORKSPACE_IDLE' "$TMP/out" || fail 'a default-lifetime change warns about SH_WORKSPACE_IDLE'
[[ "$(cm sbx-settings SH_SANDBOX_LIFETIME_SECONDS)" == 864000 ]] || fail 'the default lifetime was not written'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle idle moved with the default lifetime'
pass 'a default-lifetime change within the maximum touches no host'

# A lowered maximum never lowers the workers' idle by itself: sandboxes keep the deadlines set under
# the old maximum (the control plane never shortens one), so the bundles keep the highest idle they
# hold until SBX_LOWER_WORKSPACE_IDLE=1. No host changes, so no ack is needed.
: >"$MOCK_LOG"
run_setup export SBX_MAX_LIFETIME_DAYS=20 || fail 'a lowered maximum without SBX_LOWER_WORKSPACE_IDLE was refused'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" && grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_py312/worker.env" ||
  fail 'a lowered maximum lowered the bundles idle without SBX_LOWER_WORKSPACE_IDLE=1'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 1728000 ]] || fail 'the lowered maximum did not reach sbx-settings'
grep -q 'kept at 768h until SBX_LOWER_WORKSPACE_IDLE=1' "$TMP/out" || fail 'the run does not say the idle is kept until SBX_LOWER_WORKSPACE_IDLE=1'
grep -q 'old maximum (30 days)' "$TMP/out" || fail 'the run does not name the old maximum (30 days)'
! grep -q 'WARNING: SH_WORKSPACE_IDLE' "$TMP/out" || fail 'a kept idle warns about a host change'
! grep -q 're-run deploy/sbx/install-host.sh' "$TMP/out" || fail 'a kept idle names hosts to reinstall'
pass 'a lowered maximum keeps the bundles idle (768h), applies with no ack, and names SBX_LOWER_WORKSPACE_IDLE'

# SBX_LOWER_WORKSPACE_IDLE=1 writes the lower idle: a host change, refused unless acknowledged, with
# no advice to reinstall now (the hosts must keep the old idle until the old maximum has passed).
: >"$MOCK_LOG"
! run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_LOWER_WORKSPACE_IDLE=1 || fail 'a lowered idle was applied without SBX_ACK_HOSTS=1'
grep -q 'SH_WORKSPACE_IDLE is lowered from 768h to 528h' "$TMP/out" || fail 'the lowering refusal does not name SH_WORKSPACE_IDLE and both values'
grep -q 'install-host.sh is next run' "$TMP/out" || fail 'the lowering refusal does not say the hosts take it at the next install-host.sh'
grep -q 'after the old maximum (30 days) has passed' "$TMP/out" || fail 'the lowering refusal does not say to wait out the old maximum'
grep -q 'SBX_ACK_HOSTS=1' "$TMP/out" || fail 'the lowering refusal does not say how to acknowledge'
grep -q 'sbx_default sbx_py312' "$TMP/out" || fail 'the lowering refusal does not name the workers'
! grep -qE 'right after| now|hosts? first' "$TMP/out" || fail 'the lowering refusal advises reinstalling now'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the lowering refusal changed something first'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'the refused lowering rewrote a bundle'
pass 'SBX_LOWER_WORKSPACE_IDLE=1 is refused without SBX_ACK_HOSTS=1, with no advice to reinstall now'

# Acknowledged: the lower idle is written. The lowered maximum moves the control plane's hash and the
# in-flight cap the relay's (the apply rolls both).
run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_LOWER_WORKSPACE_IDLE=1 SBX_MAX_INFLIGHT=4 SBX_ACK_HOSTS=1 ||
  fail 'an acknowledged lowered idle failed'
grep -q 'WARNING: SH_WORKSPACE_IDLE is lowered from 768h to 528h' "$TMP/out" || fail 'the acknowledged lowering does not warn'
grep -q 'WARNING: SH_WORKSPACE_IDLE changed, with a lower SH_WORKSPACE_IDLE: re-run deploy/sbx/install-host.sh on the host of each of: sbx_default sbx_py312 only after the old maximum (30 days) has passed' "$TMP/out" ||
  fail 'the acknowledged lowering does not end by naming the hosts'
! grep -E 'WARNING' "$TMP/out" | grep -qE 'right after| now|hosts? first' || fail 'the acknowledged lowering advises reinstalling now'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 1728000 && "$(cm sbx-settings SH_SANDBOX_MAX_INFLIGHT)" == 4 ]] ||
  fail 'maximum lifetime or in-flight cap not written'
grep -qx 'SH_WORKSPACE_IDLE=528h' "$GEN/workers/sbx_default/worker.env" || fail 'the acknowledged lowering did not write 528h'
render
[[ "$(pod_hash moca-control-plane)" != "$cp_hash" && "$(pod_hash sandbox-relay)" != "$relay_hash" ]] ||
  fail 'a change to the maximum lifetime and the in-flight cap did not move the hash on both pods'
pass 'with SBX_LOWER_WORKSPACE_IDLE=1 and SBX_ACK_HOSTS=1 the lower idle (528h) is written, and the hash follows'

# A raise alters the workers' SH_WORKSPACE_IDLE, which a running worker keeps until install-host.sh
# is re-run on its host: refused before anything is applied, unless acknowledged.
: >"$MOCK_LOG"
! run_setup export SBX_MAX_INFLIGHT=4 || fail 'a raised maximum was applied without SBX_ACK_HOSTS=1'
grep -q 'SH_WORKSPACE_IDLE changes from 528h to 768h' "$TMP/out" || fail 'the refusal does not name SH_WORKSPACE_IDLE and both values'
grep -q 'SBX_MAX_LIFETIME_DAYS changed' "$TMP/out" || fail 'the refusal does not name SBX_MAX_LIFETIME_DAYS as the cause'
grep -q 'install-host.sh' "$TMP/out" || fail 'the refusal does not say to re-run install-host.sh'
grep -q 'SBX_ACK_HOSTS=1' "$TMP/out" || fail 'the refusal does not say how to acknowledge (SBX_ACK_HOSTS=1)'
grep -q 're-run install-host.sh with the new bundles on every host right after' "$TMP/out" ||
  fail 'the refusal does not say to reinstall every host right after the acknowledged run'
# A refused run writes no bundles, so there is nothing to reinstall first.
! grep -q 'install-host.sh on every host first' "$TMP/out" || fail 'the raise refusal offers reinstalling the hosts first'
grep -q 'sbx_default sbx_py312' "$TMP/out" || fail 'the refusal does not name the workers'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the maximum refusal changed something first'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 1728000 ]] || fail 'the refused maximum reached sbx-settings'
grep -qx 'SH_WORKSPACE_IDLE=528h' "$GEN/workers/sbx_default/worker.env" || fail 'the refused run rewrote a bundle'
pass 'refuses a raised maximum that alters SH_WORKSPACE_IDLE without SBX_ACK_HOSTS=1, naming it and install-host.sh'

# A bundle from 1a carries no SH_WORKSPACE_IDLE: the refusal says that, not "SBX_MAX_LIFETIME_DAYS changed".
cp "$GEN/workers/sbx_default/worker.env" "$TMP/worker.env.keep"
grep -v '^SH_WORKSPACE_IDLE=' "$TMP/worker.env.keep" >"$GEN/workers/sbx_default/worker.env"
! run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_MAX_INFLIGHT=4 || fail 'a 1a bundle was overwritten without SBX_ACK_HOSTS=1'
grep -q 'changes from unset to 528h' "$TMP/out" && grep -q 'a bundle from before increment 1b' "$TMP/out" ||
  fail 'the refusal over a 1a bundle does not say the bundle predates 1b'
! grep -q 'SBX_MAX_LIFETIME_DAYS changed' "$TMP/out" || fail 'the refusal over a 1a bundle blames the maximum'
cp "$TMP/worker.env.keep" "$GEN/workers/sbx_default/worker.env"
pass 'over a 1a bundle (no SH_WORKSPACE_IDLE) the refusal names the bundle, not the maximum'

# An unchanged maximum says nothing about hosts, and needs no ack.
run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_MAX_INFLIGHT=4 || fail 'a re-run with the same maximum was refused'
! grep -q 'SH_WORKSPACE_IDLE' "$TMP/out" || fail 'an unchanged maximum still warns about SH_WORKSPACE_IDLE'
pass 'an unchanged maximum needs no ack and gives no warning'

run_setup export SBX_ACK_HOSTS=1 || fail 'the run back to the defaults failed'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" && "$(pod_hash sandbox-relay)" == "$relay_hash" ]] ||
  fail 'a hash is not a function of the settings'
pass 'the settings hashes are a function of the settings'

# 4c. An upgrade from bundles written by the previous setup.sh (idle 216h): the first run refuses.
for e in "$GEN"/workers/*/worker.env; do
  sed 's/^SH_WORKSPACE_IDLE=.*/SH_WORKSPACE_IDLE=216h/' "$e" >"$TMP/worker.env.old" && cp "$TMP/worker.env.old" "$e"
done
: >"$MOCK_LOG"
! run_setup || fail 'bundles at 216h were left unacknowledged on upgrade'
grep -q 'changes from 216h to 768h' "$TMP/out" || fail 'the upgrade refusal does not name 216h and 768h'
grep -q 'sbx_default sbx_py312' "$TMP/out" || fail 'the upgrade refusal does not name the workers'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the upgrade refusal changed something first'
[[ -z "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" || "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 2592000 ]] ||
  fail 'the refused upgrade moved the maximum in the ConfigMap'
pass 'an upgrade from 216h bundles refuses without SBX_ACK_HOSTS=1'

# SBX_MAX_LIFETIME_DAYS=off takes this setup.sh before the hosts can be reinstalled: idle lifetimes
# stay off (no SH_SANDBOX_MAX_LIFETIME_SECONDS, so the control plane keeps the absolute lifetime) and
# the idle is SBX_LIFETIME_DAYS plus two days, as before: no host change. The previous setup.sh
# wrote no maximum into sbx-settings (a live one floors the idle: below).
drop_max() { jq 'del(.data.SH_SANDBOX_MAX_LIFETIME_SECONDS)' "$MOCK_STATE/configmap-sbx-settings.json" >"$TMP/cm.json" && mv "$TMP/cm.json" "$MOCK_STATE/configmap-sbx-settings.json"; }
set_max() { jq --arg v "$1" '.data.SH_SANDBOX_MAX_LIFETIME_SECONDS = $v' "$MOCK_STATE/configmap-sbx-settings.json" >"$TMP/cm.json" && mv "$TMP/cm.json" "$MOCK_STATE/configmap-sbx-settings.json"; }
drop_max
: >"$MOCK_LOG"
run_setup export SBX_MAX_LIFETIME_DAYS=off || fail 'SBX_MAX_LIFETIME_DAYS=off over 216h bundles was refused'
! grep -q 'SH_WORKSPACE_IDLE' "$TMP/out" || fail 'SBX_MAX_LIFETIME_DAYS=off warns about SH_WORKSPACE_IDLE'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_WORKSPACE_IDLE=216h' "$GEN/workers/$w/worker.env" || fail "SBX_MAX_LIFETIME_DAYS=off moved the $w bundle off 216h"
done
! jq -e '.data | has("SH_SANDBOX_MAX_LIFETIME_SECONDS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null ||
  fail 'SBX_MAX_LIFETIME_DAYS=off wrote SH_SANDBOX_MAX_LIFETIME_SECONDS'
[[ "$(cm sbx-settings SH_SANDBOX_LIFETIME_SECONDS)" == 604800 ]] || fail 'SBX_MAX_LIFETIME_DAYS=off lost the lifetime'
render
grep -A5 -- '- name: SH_SANDBOX_MAX_LIFETIME_SECONDS$' "$TMP/render.yaml" | grep -q 'optional: true' ||
  fail 'the control plane does not read SH_SANDBOX_MAX_LIFETIME_SECONDS as optional'
pass 'SBX_MAX_LIFETIME_DAYS=off over 216h bundles applies with no ack: bundles stay 216h, no maximum in sbx-settings'

run_setup export SBX_ACK_HOSTS=1 || fail 'the acknowledged upgrade failed'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'the acknowledged upgrade did not write 768h'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 2592000 ]] || fail 'the acknowledged upgrade did not write the maximum'
pass 'an upgrade from 216h bundles applies with SBX_ACK_HOSTS=1'

# off checks nothing against the maximum: SBX_LIFETIME_DAYS may be any of 1-30.
run_setup export SBX_MAX_LIFETIME_DAYS=off SBX_LIFETIME_DAYS=30 || fail 'SBX_MAX_LIFETIME_DAYS=off refused SBX_LIFETIME_DAYS=30'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'off at 30 d did not keep 768h'
[[ "$(cm sbx-settings SH_SANDBOX_LIFETIME_SECONDS)" == 2592000 ]] || fail 'off at 30 d did not write the lifetime'
[[ -z "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" ]] || fail 'off at 30 d wrote a maximum'
run_setup true || fail 'the run back to the defaults failed'
pass 'SBX_MAX_LIFETIME_DAYS=off rejects no SBX_LIFETIME_DAYS of 1-30'

# off over 768h bundles lowers nothing numeric, but sandboxes may still hold deadlines set under the
# previous maximum (30 d): the bundles keep 768h, in off's own words, until SBX_LOWER_WORKSPACE_IDLE=1
# (with an ack, as any lowering).
: >"$MOCK_LOG"
run_setup export SBX_MAX_LIFETIME_DAYS=off || fail 'off over 768h bundles was refused'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/$w/worker.env" || fail "off over 768h bundles moved the $w bundle off 768h"
done
[[ -z "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" ]] || fail 'off over 768h bundles wrote a maximum'
grep -q 'SH_WORKSPACE_IDLE stays at 768h: idle lifetimes are off now, but sandboxes may still hold deadlines set under the previous maximum (30 days)' "$TMP/out" ||
  fail 'off over 768h bundles does not say why the idle stays at 768h'
grep -q 'SBX_LOWER_WORKSPACE_IDLE=1 for one run only once 30 days have passed since the run that turned idle lifetimes off' "$TMP/out" ||
  fail 'off over 768h bundles does not say when SBX_LOWER_WORKSPACE_IDLE=1 is safe'
! grep -qE 'with the lower maximum|lowered SBX_MAX_LIFETIME_DAYS' "$TMP/out" || fail 'off over 768h bundles is worded as a lowered maximum'
! grep -q 'WARNING: SH_WORKSPACE_IDLE' "$TMP/out" || fail 'off over 768h bundles warns about a host change'
! grep -q 're-run deploy/sbx/install-host.sh' "$TMP/out" || fail 'off over 768h bundles names hosts to reinstall'
# The next off run reads no maximum in sbx-settings: the bundles alone keep 768h.
run_setup export SBX_MAX_LIFETIME_DAYS=off || fail 'a second off run over 768h bundles was refused'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'a second off run dropped the bundles below 768h'
grep -q 'SH_WORKSPACE_IDLE stays at 768h' "$TMP/out" || fail 'a second off run does not say the idle stays at 768h'
: >"$MOCK_LOG"
! run_setup export SBX_MAX_LIFETIME_DAYS=off SBX_LOWER_WORKSPACE_IDLE=1 || fail 'off lowered the idle without SBX_ACK_HOSTS=1'
grep -q 'SH_WORKSPACE_IDLE is lowered from 768h to 216h' "$TMP/out" || fail 'the off lowering refusal does not name both values'
grep -q 'after the old maximum (30 days) has passed since the run that turned idle lifetimes off' "$TMP/out" ||
  fail 'the off lowering refusal does not name the run that turned idle lifetimes off'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the off lowering refusal changed something first'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'the refused off lowering rewrote a bundle'
run_setup export SBX_MAX_LIFETIME_DAYS=off SBX_LOWER_WORKSPACE_IDLE=1 SBX_ACK_HOSTS=1 || fail 'the acknowledged off lowering failed'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_WORKSPACE_IDLE=216h' "$GEN/workers/$w/worker.env" || fail "the acknowledged off lowering did not write 216h for $w"
done
grep -q 're-run deploy/sbx/install-host.sh on the host of each of: sbx_default sbx_py312 only after the old maximum (30 days) has passed since the run that turned idle lifetimes off' "$TMP/out" ||
  fail 'the acknowledged off lowering does not end by naming the hosts and when'
run_setup export SBX_ACK_HOSTS=1 || fail 'the run back to the defaults failed'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'the run back to the defaults did not write 768h'
pass 'off over 768h bundles keeps 768h in its own words; only SBX_LOWER_WORKSPACE_IDLE=1 with an ack writes 216h'

# With no worker bundles (.generated/ lost) the hosts' idle is unknown: on an existing deployment,
# turning idle lifetimes on or changing the maximum is refused before anything is applied, unless
# acknowledged; off, or the maximum the ConfigMap already holds, is not.
rm -rf "$GEN/workers"
drop_max
: >"$MOCK_LOG"
! run_setup true || fail 'turned idle lifetimes on with no worker bundles to compare'
grep -q 'the bundles the hosts run are unknown (no deploy/sbx/.generated/workers)' "$TMP/out" || fail 'the refusal does not say the bundles are unknown'
grep -q 'SBX_ACK_HOSTS=1' "$TMP/out" && grep -q 'SBX_MAX_LIFETIME_DAYS=off' "$TMP/out" || fail 'the refusal does not name SBX_ACK_HOSTS=1 and off'
grep -q 'install-host.sh' "$TMP/out" || fail 'the refusal does not say to reinstall the hosts'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the unknown-bundles refusal changed something first'
[[ ! -d "$GEN/workers" ]] || fail 'the refused run wrote bundles'
[[ -z "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" ]] || fail 'the refused run wrote the maximum'
run_setup export SBX_MAX_LIFETIME_DAYS=off || fail 'SBX_MAX_LIFETIME_DAYS=off with no worker bundles was refused'
grep -qx 'SH_WORKSPACE_IDLE=216h' "$GEN/workers/sbx_default/worker.env" || fail 'off with no bundles did not write 216h'
rm -rf "$GEN/workers"
run_setup export SBX_ACK_HOSTS=1 || fail 'the acknowledged run with no worker bundles failed'
grep -q 'WARNING: SH_WORKSPACE_IDLE changed: re-run deploy/sbx/install-host.sh now on the host of each of: sbx_default sbx_py312' "$TMP/out" ||
  fail 'the acknowledged run with no worker bundles does not name the hosts to reinstall'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 2592000 ]] || fail 'the acknowledged run did not write the maximum'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'the acknowledged run did not write 768h'
rm -rf "$GEN/workers"
: >"$MOCK_LOG"
! run_setup export SBX_MAX_LIFETIME_DAYS=20 || fail 'changed the maximum with no worker bundles to compare'
grep -q 'the bundles the hosts run are unknown' "$TMP/out" || fail 'a changed maximum with no bundles is not refused as unknown'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the changed-maximum refusal changed something first'
run_setup true || fail 'the maximum sbx-settings already holds was refused with no worker bundles'
pass 'with no worker bundles, turning idle lifetimes on or changing the maximum is refused unless acknowledged; off and an unchanged maximum apply'

# With no worker bundles, sandboxes may still hold deadlines up to the maximum sbx-settings holds
# (2592000 s, 30 d, from an earlier run): a run that turns idle lifetimes off, or lowers the maximum,
# keeps the workers' idle at that maximum plus two days (768h) until SBX_LOWER_WORKSPACE_IDLE=1, as
# over known bundles, and never says to reinstall the hosts now.
rm -rf "$GEN/workers"
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 2592000 ]] || fail 'precondition: sbx-settings holds a 30 d maximum'
run_setup export SBX_MAX_LIFETIME_DAYS=off || fail 'off with no bundles under a live 30 d maximum was refused'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/$w/worker.env" || fail "off with no bundles under a live 30 d maximum wrote the $w bundle below 768h"
done
! jq -e '.data | has("SH_SANDBOX_MAX_LIFETIME_SECONDS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null ||
  fail 'off with no bundles wrote SH_SANDBOX_MAX_LIFETIME_SECONDS'
grep -q 'SH_WORKSPACE_IDLE is set to 768h, not 216h: the live sbx-settings allows deadlines up to 30 days' "$TMP/out" ||
  fail 'off with no bundles does not say the live maximum sets the idle at 768h'
! grep -qE 'install-host.sh now|right after' "$TMP/out" || fail 'off with no bundles says to reinstall the hosts now'
pass 'with no worker bundles, off under a live 30 d maximum keeps 768h bundles and drops the key'

rm -rf "$GEN/workers"
set_max 2592000
run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_ACK_HOSTS=1 || fail 'an acknowledged lowered maximum with no bundles failed'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/$w/worker.env" || fail "a lowered maximum with no bundles wrote the $w bundle below 768h"
done
[[ "$(cm sbx-settings SH_SANDBOX_MAX_LIFETIME_SECONDS)" == 1728000 ]] || fail 'the lowered maximum with no bundles did not reach sbx-settings'
grep -q 'SH_WORKSPACE_IDLE is set to 768h, not 528h: the live sbx-settings allows deadlines up to 30 days' "$TMP/out" ||
  fail 'a lowered maximum with no bundles does not say the live maximum sets the idle at 768h'
grep -q 'SBX_LOWER_WORKSPACE_IDLE=1' "$TMP/out" || fail 'a lowered maximum with no bundles does not name SBX_LOWER_WORKSPACE_IDLE'
! grep -qE 'install-host.sh now|right after' "$TMP/out" || fail 'a lowered maximum with no bundles says to reinstall the hosts now'
pass 'with no worker bundles, a lowered maximum (acknowledged) keeps 768h bundles and says nothing about reinstalling now'

# Bundles below the live maximum's idle (216h under a live 30 d), with a lowered maximum: the floor
# comes from the live sbx-settings, so the run raises the bundles (refused unless acked) and never
# says the idle "would drop" (nothing in the bundles drops).
set_max 2592000
for e in "$GEN"/workers/*/worker.env; do
  sed 's/^SH_WORKSPACE_IDLE=.*/SH_WORKSPACE_IDLE=216h/' "$e" >"$TMP/worker.env.old" && cp "$TMP/worker.env.old" "$e"
done
: >"$MOCK_LOG"
! run_setup export SBX_MAX_LIFETIME_DAYS=20 || fail '216h bundles under a live 30 d maximum were raised unacknowledged'
grep -q 'SH_WORKSPACE_IDLE is set to 768h, not 528h: the live sbx-settings allows deadlines up to 30 days' "$TMP/out" ||
  fail 'the run does not say the live maximum sets the idle'
grep -q 'changes from 216h to 768h' "$TMP/out" || fail 'the raise refusal does not name 216h and 768h'
! grep -q 'would drop from' "$TMP/out" || fail 'the run says the idle would drop while it raises the bundles'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the raise refusal under a live maximum changed something first'
pass 'bundles below the live maximum: one consistent message, refused as a raise unless acked'

rm -rf "$GEN/workers"
set_max 2592000
: >"$MOCK_LOG"
! run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_LOWER_WORKSPACE_IDLE=1 || fail 'a lowered idle with no bundles was applied without SBX_ACK_HOSTS=1'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the lowered idle refusal with no bundles changed something first'
[[ ! -d "$GEN/workers" ]] || fail 'the refused lowered idle wrote bundles'
run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_LOWER_WORKSPACE_IDLE=1 SBX_ACK_HOSTS=1 || fail 'an acknowledged lowered idle with no bundles failed'
grep -qx 'SH_WORKSPACE_IDLE=528h' "$GEN/workers/sbx_default/worker.env" || fail 'the acknowledged lowered idle with no bundles did not write 528h'
grep -q 'only after the old maximum (30 days) has passed since the run that lowered SBX_MAX_LIFETIME_DAYS' "$TMP/out" ||
  fail 'the acknowledged lowered idle with no bundles does not say to wait out the old maximum'
! grep -qE 'install-host.sh now|right after' "$TMP/out" || fail 'the acknowledged lowered idle with no bundles says to reinstall now'
rm -rf "$GEN/workers"
set_max 2592000
: >"$MOCK_LOG"
! run_setup export SBX_MAX_LIFETIME_DAYS=off SBX_LOWER_WORKSPACE_IDLE=1 || fail 'off lowered the idle with no bundles without SBX_ACK_HOSTS=1'
[[ ! -d "$GEN/workers" ]] || fail 'the refused off lowering with no bundles wrote bundles'
run_setup export SBX_MAX_LIFETIME_DAYS=off SBX_LOWER_WORKSPACE_IDLE=1 SBX_ACK_HOSTS=1 || fail 'the acknowledged off lowering with no bundles failed'
grep -qx 'SH_WORKSPACE_IDLE=216h' "$GEN/workers/sbx_default/worker.env" || fail 'the acknowledged off lowering with no bundles did not write 216h'
rm -rf "$GEN/workers"
run_setup export SBX_ACK_HOSTS=1 || fail 'the run back to the defaults failed'
grep -qx 'SH_WORKSPACE_IDLE=768h' "$GEN/workers/sbx_default/worker.env" || fail 'the run back to the defaults did not write 768h'
pass 'with no worker bundles, SBX_LOWER_WORKSPACE_IDLE=1 under a live maximum is a host change: refused unless acknowledged (528h; off: 216h)'

# 4b'. A template, subject or quota change is the control plane's alone: it rolls the control plane
# and not the relay, so running Execs survive it (docs/operate/sandbox-service/runbook.md §5).
run_setup export SBX_TEMPLATES_FILE="$TMP/one.json" SBX_ALLOWED_SUBJECTS='github:1' SBX_MAX_PER_SUBJECT=7 \
  SBX_MAX_CONCURRENT_CREATES=32 ||
  fail 'a run with one template, one subject and a new quota failed'
[[ "$(cm sbx-settings SH_SANDBOX_MAX_CONCURRENT_CREATES)" == 32 ]] || fail 'SBX_MAX_CONCURRENT_CREATES=32 is not written'
render
[[ "$(pod_hash moca-control-plane)" != "$cp_hash" ]] || fail 'a template change did not move the control plane hash'
[[ "$(pod_hash sandbox-relay)" == "$relay_hash" ]] || fail 'a template, subject or quota change moved the relay hash'
run_setup true || fail 'the run back to the defaults failed'
pass 'a template, subject or quota change rolls the control plane and not the relay'

# 4c. The token lifetime and the retention are inputs, written in seconds, and in the hash.
run_setup export SBX_TOKEN_TTL_MINUTES=30 SBX_RETENTION_DAYS=30 || fail 'a run with a token TTL and retention failed'
[[ "$(cm sbx-settings SH_SANDBOX_TOKEN_TTL_SECONDS)" == 1800 ]] || fail 'SBX_TOKEN_TTL_MINUTES=30 is not 1800 s'
[[ "$(cm sbx-settings SH_SANDBOX_RETENTION_SECONDS)" == 2592000 ]] || fail 'SBX_RETENTION_DAYS=30 is not 2592000 s'
render
[[ "$(pod_hash moca-control-plane)" != "$cp_hash" ]] || fail 'the token TTL and retention are not in the settings hash'
grep -A4 -- '- name: SH_SANDBOX_TOKEN_TTL_SECONDS$' "$TMP/render.yaml" | grep -q 'name: sbx-settings' ||
  fail 'the control plane does not read SH_SANDBOX_TOKEN_TTL_SECONDS from sbx-settings'
grep -A4 -- '- name: SH_SANDBOX_RETENTION_SECONDS$' "$TMP/render.yaml" | grep -q 'name: sbx-settings' ||
  fail 'the control plane does not read SH_SANDBOX_RETENTION_SECONDS from sbx-settings'
run_setup true || fail 'the run back to the defaults failed'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'the hash did not return with the defaults'
pass 'SBX_TOKEN_TTL_MINUTES and SBX_RETENTION_DAYS reach sbx-settings in seconds, and move the hash'

# 4c'. The lease policy (lease-mode spec §8.1): SBX_MODES_ALLOWED and SBX_IDLE_CEILING_S reach
# sbx-settings and move the hash; the ceiling also reaches every worker bundle, so the control
# plane's clamp and the worker's agree.
run_setup export SBX_MODES_ALLOWED=per-exec,lease,lease+processes SBX_IDLE_CEILING_S=3600 SBX_JANITOR_WAIT_MINUTES=76 ||
  fail 'a run with a lease policy failed'
[[ "$(cm sbx-settings SH_SANDBOX_MODES_ALLOWED)" == per-exec,lease,lease+processes ]] || fail 'SBX_MODES_ALLOWED not written'
[[ "$(cm sbx-settings SH_SANDBOX_IDLE_CEILING_S)" == 3600 ]] || fail 'SBX_IDLE_CEILING_S not written'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_LEASE_IDLE_CEILING_S=3600' "$GEN/workers/$w/worker.env" || fail "the $w bundle's idle ceiling is not 3600"
  [[ "$(grep -c '^SH_LEASE_IDLE_CEILING_S=' "$GEN/workers/$w/worker.env")" == 1 ]] || fail "the $w bundle has the idle ceiling twice"
done
render
[[ "$(pod_hash moca-control-plane)" != "$cp_hash" ]] || fail 'the lease policy is not in the settings hash'
grep -A4 -- '- name: SH_SANDBOX_MODES_ALLOWED$' "$TMP/render.yaml" | grep -q 'name: sbx-settings' ||
  fail 'the control plane does not read SH_SANDBOX_MODES_ALLOWED from sbx-settings'
grep -A4 -- '- name: SH_SANDBOX_IDLE_CEILING_S$' "$TMP/render.yaml" | grep -q 'name: sbx-settings' ||
  fail 'the control plane does not read SH_SANDBOX_IDLE_CEILING_S from sbx-settings'
run_setup true || fail 'the run back to the defaults failed'
[[ "$(cm sbx-settings SH_SANDBOX_MODES_ALLOWED)" == per-exec,lease,lease+processes ]] || fail 'the run back to the defaults did not return to levels 1 and 2 (per-exec,lease,lease+processes)'
grep -qx 'SH_LEASE_IDLE_CEILING_S=1800' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle ceiling did not return to 1800'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'the hash did not return with the defaults'
pass 'SBX_MODES_ALLOWED and SBX_IDLE_CEILING_S reach sbx-settings and move the hash; the ceiling reaches every worker bundle'

# 4c'''. SBX_LEASE_CACHE_DROP_S (#1011) reaches every worker bundle as SH_LEASE_CACHE_DROP_S, 0
# included (the drop off). It is the workers' alone: the control plane's settings and hash do not
# move. A running worker keeps its old value until install-host.sh is re-run, so a change warns and
# names the hosts, as a ceiling change does.
run_setup export SBX_LEASE_CACHE_DROP_S=0 || fail 'a run with the cache drop off failed'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_LEASE_CACHE_DROP_S=0' "$GEN/workers/$w/worker.env" || fail "the $w bundle's cache drop is not 0"
  [[ "$(grep -c '^SH_LEASE_CACHE_DROP_S=' "$GEN/workers/$w/worker.env")" == 1 ]] || fail "the $w bundle has the cache drop twice"
done
grep -q 'WARNING: SH_LEASE_CACHE_DROP_S changes from 30 to 0' "$TMP/out" ||
  fail 'a cache drop change does not warn, naming SH_LEASE_CACHE_DROP_S and both values'
grep -q 'WARNING: SH_LEASE_CACHE_DROP_S changed: re-run deploy/sbx/install-host.sh now on the host of each of: sbx_default sbx_py312' "$TMP/out" ||
  fail 'a cache drop change does not end by naming the hosts to reinstall'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'the cache drop moved the control plane hash'
run_setup export SBX_LEASE_CACHE_DROP_S=0 || fail 'a re-run with the same cache drop failed'
! grep -q 'SH_LEASE_CACHE_DROP_S' "$TMP/out" || fail 'an unchanged cache drop still warns'
run_setup true || fail 'the run back to the default cache drop failed'
grep -qx 'SH_LEASE_CACHE_DROP_S=30' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle cache drop did not return to 30'
grep -q 'WARNING: SH_LEASE_CACHE_DROP_S changes from 0 to 30' "$TMP/out" || fail 'the cache drop back to 30 does not warn'
pass 'SBX_LEASE_CACHE_DROP_S reaches every worker bundle, 0 included, and a change names the hosts to reinstall'

# 4c''''. SBX_LEASE_CACHE_DROP_CEILING_S reaches sbx-settings as SH_SANDBOX_CACHE_DROP_CEILING_S and
# every worker bundle as SH_LEASE_CACHE_DROP_CEILING_S, so both clamp an owner's cache drop alike. It
# moves the control plane's hash; a bundle change warns and names the hosts.
run_setup export SBX_LEASE_CACHE_DROP_CEILING_S=600 || fail 'a run with a cache drop ceiling failed'
[[ "$(cm sbx-settings SH_SANDBOX_CACHE_DROP_CEILING_S)" == 600 ]] || fail 'SBX_LEASE_CACHE_DROP_CEILING_S not written'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_LEASE_CACHE_DROP_CEILING_S=600' "$GEN/workers/$w/worker.env" || fail "the $w bundle's cache drop ceiling is not 600"
  [[ "$(grep -c '^SH_LEASE_CACHE_DROP_CEILING_S=' "$GEN/workers/$w/worker.env")" == 1 ]] ||
    fail "the $w bundle has the cache drop ceiling twice"
done
grep -q 'WARNING: SH_LEASE_CACHE_DROP_CEILING_S changes from 1800 to 600' "$TMP/out" ||
  fail 'a cache drop ceiling change does not warn, naming SH_LEASE_CACHE_DROP_CEILING_S and both values'
grep -q 'WARNING: SH_LEASE_CACHE_DROP_CEILING_S changed: re-run deploy/sbx/install-host.sh now on the host of each of: sbx_default sbx_py312' "$TMP/out" ||
  fail 'a cache drop ceiling change does not end by naming the hosts to reinstall'
render
[[ "$(pod_hash moca-control-plane)" != "$cp_hash" ]] || fail 'the cache drop ceiling is not in the settings hash'
grep -A4 -- '- name: SH_SANDBOX_CACHE_DROP_CEILING_S$' "$TMP/render.yaml" | grep -q 'name: sbx-settings' ||
  fail 'the control plane does not read SH_SANDBOX_CACHE_DROP_CEILING_S from sbx-settings'
run_setup true || fail 'the run back to the default cache drop ceiling failed'
grep -qx 'SH_LEASE_CACHE_DROP_CEILING_S=1800' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle cache drop ceiling did not return to 1800'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'the hash did not return with the default cache drop ceiling'
pass 'SBX_LEASE_CACHE_DROP_CEILING_S reaches sbx-settings and every worker bundle, moves the hash, and a change names the hosts'

# 4d. SBX_LEASE_FPR_ORDER (#1349) reaches every worker bundle as SH_LEASE_FPR_ORDER, kernel
# included, and is the workers' alone: the control plane's settings and hash do not move. A running
# worker keeps its old order until install-host.sh is re-run, so a change warns and names the hosts.
run_setup export SBX_LEASE_FPR_ORDER=kernel || fail 'a run with the kernel page order failed'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_LEASE_FPR_ORDER=kernel' "$GEN/workers/$w/worker.env" || fail "the $w bundle's page order is not kernel"
  [[ "$(grep -c '^SH_LEASE_FPR_ORDER=' "$GEN/workers/$w/worker.env")" == 1 ]] || fail "the $w bundle has the page order twice"
done
grep -q 'WARNING: SH_LEASE_FPR_ORDER changes from 4 to kernel' "$TMP/out" ||
  fail 'a page order change does not warn, naming SH_LEASE_FPR_ORDER and both values'
grep -q 'WARNING: SH_LEASE_FPR_ORDER changed: re-run deploy/sbx/install-host.sh now on the host of each of: sbx_default sbx_py312' "$TMP/out" ||
  fail 'a page order change does not end by naming the hosts to reinstall'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'the page order moved the control plane hash'
run_setup export SBX_LEASE_FPR_ORDER=kernel || fail 'a re-run with the same page order failed'
! grep -q 'SH_LEASE_FPR_ORDER' "$TMP/out" || fail 'an unchanged page order still warns'
# 0 is an order, not "unset": the operator's case for the most freed memory.
run_setup export SBX_LEASE_FPR_ORDER=0 || fail 'a run with page order 0 failed'
grep -qx 'SH_LEASE_FPR_ORDER=0' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle page order is not 0'
grep -q 'WARNING: SH_LEASE_FPR_ORDER changes from kernel to 0' "$TMP/out" || fail 'the page order change to 0 does not warn'
run_setup true || fail 'the run back to the default page order failed'
grep -qx 'SH_LEASE_FPR_ORDER=4' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle page order did not return to 4'
grep -q 'WARNING: SH_LEASE_FPR_ORDER changes from 0 to 4' "$TMP/out" || fail 'the page order back to 4 does not warn'
pass 'SBX_LEASE_FPR_ORDER reaches every worker bundle, kernel included, and a change names the hosts to reinstall'

# 4d''. SBX_LEASE_HINTS reaches every worker bundle as SH_LEASE_HINTS and is the workers' alone, and a
# change warns and names the hosts, as for the page order. off, the default, writes no line.
run_setup export SBX_LEASE_HINTS=shadow || fail 'a run with shadow lease hints failed'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_LEASE_HINTS=shadow' "$GEN/workers/$w/worker.env" || fail "the $w bundle's lease hints are not shadow"
  [[ "$(grep -c '^SH_LEASE_HINTS=' "$GEN/workers/$w/worker.env")" == 1 ]] || fail "the $w bundle has lease hints twice"
done
grep -q 'WARNING: SH_LEASE_HINTS changes from off to shadow' "$TMP/out" ||
  fail 'a lease hints change does not warn, naming SH_LEASE_HINTS and both values'
grep -q 'WARNING: SH_LEASE_HINTS changed: re-run deploy/sbx/install-host.sh now on the host of each of: sbx_default sbx_py312' "$TMP/out" ||
  fail 'a lease hints change does not end by naming the hosts to reinstall'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'lease hints moved the control plane hash'
run_setup export SBX_LEASE_HINTS=shadow || fail 'a re-run with the same lease hints failed'
! grep -q 'SH_LEASE_HINTS' "$TMP/out" || fail 'unchanged lease hints still warn'
run_setup true || fail 'the run back to the default lease hints failed'
! grep -q '^SH_LEASE_HINTS=' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle lease hints did not return to off (no line)'
grep -q 'WARNING: SH_LEASE_HINTS changes from shadow to off' "$TMP/out" || fail 'lease hints back to off do not warn'
pass 'SBX_LEASE_HINTS reaches every worker bundle, and a change names the hosts to reinstall'

# 4d'''. SBX_LEASE_HINTS=on and SBX_LEASE_TIMING reach every worker bundle; unset timing writes no
# line, and a change warns as for the hints.
run_setup export SBX_LEASE_HINTS=on SBX_LEASE_TIMING=after_turn:off,waiting:120 || fail 'a run with hints on and a timing failed'
for w in sbx_default sbx_py312; do
  grep -qx 'SH_LEASE_TIMING=after_turn:off,waiting:120' "$GEN/workers/$w/worker.env" || fail "the $w bundle has no lease timing"
done
grep -q 'WARNING: SH_LEASE_TIMING changes from unset to after_turn:off,waiting:120' "$TMP/out" ||
  fail 'a lease timing change does not warn, naming SH_LEASE_TIMING and both values'
! grep -q 'has no effect' "$TMP/out" || fail 'a timing with hints on warns that it has no effect'
run_setup export SBX_LEASE_HINTS=on || fail 'the run back to unset timing failed'
! grep -q '^SH_LEASE_TIMING=' "$GEN/workers/sbx_default/worker.env" || fail 'unset timing kept a line'
grep -q 'WARNING: SH_LEASE_TIMING changes from after_turn:off,waiting:120 to unset' "$TMP/out" || fail 'timing back to unset does not warn'
# A timing with hints not on is accepted, so it can be staged, and warned about.
run_setup export SBX_LEASE_HINTS=shadow SBX_LEASE_TIMING=after_turn:60 || fail 'a timing with hints shadow was refused'
grep -q 'WARNING: SBX_LEASE_TIMING has no effect unless SBX_LEASE_HINTS=on' "$TMP/out" ||
  fail 'a timing with hints shadow does not warn'
run_setup true || fail 'the run back to the default lease hints failed'
pass 'SBX_LEASE_HINTS=on and SBX_LEASE_TIMING reach every worker bundle; a timing without on warns'

# 4c''. A running worker keeps the SH_LEASE_IDLE_CEILING_S it was installed with until install-host.sh
# is re-run on its host, so a ceiling change names the hosts to reinstall. A warning, not a refusal:
# a worker on its old ceiling only clamps an owner's idle timeout differently (plan-4 triage, Task 10).
run_setup export SBX_IDLE_CEILING_S=3600 || fail 'a ceiling change was refused'
grep -q 'WARNING: SH_LEASE_IDLE_CEILING_S changes from 1800 to 3600' "$TMP/out" ||
  fail 'a ceiling change does not warn, naming SH_LEASE_IDLE_CEILING_S and both values'
grep -q 'WARNING: SH_LEASE_IDLE_CEILING_S changed: re-run deploy/sbx/install-host.sh now on the host of each of: sbx_default sbx_py312' "$TMP/out" ||
  fail 'a ceiling change does not end by naming the hosts to reinstall'
! grep -q 'SH_WORKSPACE_IDLE' "$TMP/out" || fail 'a ceiling change alone warns about SH_WORKSPACE_IDLE'
grep -qx 'SH_LEASE_IDLE_CEILING_S=3600' "$GEN/workers/sbx_default/worker.env" || fail 'the warned run did not write the new ceiling'
run_setup export SBX_IDLE_CEILING_S=3600 || fail 'a re-run with the same ceiling failed'
! grep -q 'SH_LEASE_IDLE_CEILING_S' "$TMP/out" || fail 'an unchanged ceiling still warns'
! grep -q 're-run deploy/sbx/install-host.sh now' "$TMP/out" || fail 'an unchanged ceiling still names hosts to reinstall'
# A ceiling change with a maximum-lifetime change: both settings, each host once.
# Lowered, the line says to wait out the old maximum, for both settings.
run_setup export SBX_MAX_LIFETIME_DAYS=10 SBX_LOWER_WORKSPACE_IDLE=1 SBX_ACK_HOSTS=1 || fail 'a ceiling and lowered idle change with SBX_ACK_HOSTS=1 failed'
grep -q 'WARNING: SH_LEASE_IDLE_CEILING_S changes from 3600 to 1800' "$TMP/out" || fail 'the ceiling back to 1800 does not warn'
grep -q 'WARNING: SH_WORKSPACE_IDLE and SH_LEASE_IDLE_CEILING_S changed, with a lower SH_WORKSPACE_IDLE: re-run deploy/sbx/install-host.sh on the host of each of: sbx_default sbx_py312 only after' "$TMP/out" ||
  fail 'both changes do not end with one line naming both settings and each host once'
! grep -q 're-run deploy/sbx/install-host.sh now' "$TMP/out" || fail 'a lowered idle with a ceiling change says to reinstall now'
# Raised, the line says now.
run_setup export SBX_MAX_LIFETIME_DAYS=20 SBX_IDLE_CEILING_S=3600 SBX_ACK_HOSTS=1 || fail 'a ceiling and raised maximum change with SBX_ACK_HOSTS=1 failed'
grep -q 'WARNING: SH_WORKSPACE_IDLE and SH_LEASE_IDLE_CEILING_S changed: re-run deploy/sbx/install-host.sh now on the host of each of: sbx_default sbx_py312$' "$TMP/out" ||
  fail 'both raised changes do not end with one line naming both settings and each host once'
run_setup export SBX_MAX_LIFETIME_DAYS=10 SBX_LOWER_WORKSPACE_IDLE=1 SBX_ACK_HOSTS=1 || fail 'the run back to a 10 d maximum failed'
# A bundle from before the ceiling existed: install-host.sh gives such a worker 1800, so only a ceiling
# other than 1800 is a change.
grep -v '^SH_LEASE_IDLE_CEILING_S=' "$GEN/workers/sbx_py312/worker.env" >"$TMP/worker.env.nocap"
cp "$TMP/worker.env.nocap" "$GEN/workers/sbx_py312/worker.env"
run_setup export SBX_MAX_LIFETIME_DAYS=10 || fail 'a re-run over a bundle without a ceiling failed'
! grep -q 'SH_LEASE_IDLE_CEILING_S' "$TMP/out" || fail 'a bundle without a ceiling, at the default 1800, warns'
cp "$TMP/worker.env.nocap" "$GEN/workers/sbx_py312/worker.env"
run_setup export SBX_MAX_LIFETIME_DAYS=10 SBX_IDLE_CEILING_S=600 || fail 'a ceiling change over a bundle without one failed'
grep -q 'WARNING: SH_LEASE_IDLE_CEILING_S changes from 1800 to 600' "$TMP/out" || fail 'the change from a bundle without a ceiling does not warn from 1800'
run_setup export SBX_ACK_HOSTS=1 || fail 'the run back to the defaults failed'
pass 'a ceiling change warns and names the hosts to reinstall (with a lifetime change, one line, each host once)'

# 4d. The janitor's wait (spec §8.1, §8.3): per-exec only, default max(60, TTL + 5) minutes, so the
# default at the longest token lifetime (60 min) is 65 min, not the refused 60; an explicit one must
# exceed TTL + 30 s. (With a lease mode allowed, the default since #844, 4d' raises it further.)
run_setup export SBX_MODES_ALLOWED=per-exec SBX_TOKEN_TTL_MINUTES=60 || fail 'the default janitor wait was refused at a 60 min token lifetime'
grep -qx 'SBX_JANITOR_AGE=3900' "$GEN/janitor/janitor.env" || fail "default wait at TTL 60 is not 65 min: $(cat "$GEN/janitor/janitor.env")"
run_setup export SBX_MODES_ALLOWED=per-exec SBX_TOKEN_TTL_MINUTES=60 SBX_JANITOR_WAIT_MINUTES=61 || fail 'a 61 min wait was refused at a 60 min token lifetime'
grep -qx 'SBX_JANITOR_AGE=3660' "$GEN/janitor/janitor.env" || fail 'SBX_JANITOR_WAIT_MINUTES=61 is not 3660 s'
run_setup export SBX_JANITOR_WAIT_MINUTES=120 || fail 'a 120 min wait was refused'
grep -qx 'SBX_JANITOR_AGE=7200' "$GEN/janitor/janitor.env" || fail 'SBX_JANITOR_WAIT_MINUTES=120 is not 7200 s'
pass 'the janitor wait defaults to max(60, TTL + 5) min (65 at TTL 60), and an explicit one is written in seconds'

# 4d'. The idle ceiling against the janitor (review #4569829097): with a lease mode allowed, a token
# minted before a delete keeps a lease live for its lifetime plus 30 s plus the idle timeout, so the
# wait must exceed all three; the defaults (15 min, 1800 s) pass. Per-exec only, the ceiling is unused.
run_setup export SBX_MODES_ALLOWED=per-exec,lease || fail 'the default wait was refused with lease allowed at the default ceiling'
grep -qx 'SBX_JANITOR_AGE=3600' "$GEN/janitor/janitor.env" || fail 'the default wait moved at the default ceiling (60 min already exceeds 2730 s)'
# Left unset, the wait is raised to the lease bound rather than refused (#844: lease is allowed by
# default, so an upgrade with a longer token lifetime or ceiling must not stop at this check).
run_setup true || fail 'the default modes with the default wait failed'
grep -qx 'SBX_JANITOR_AGE=3600' "$GEN/janitor/janitor.env" || fail 'the default modes moved the default wait'
run_setup export SBX_IDLE_CEILING_S=3600 || fail 'an unset wait was not raised for a 3600 s ceiling'
grep -qx 'SBX_JANITOR_AGE=4560' "$GEN/janitor/janitor.env" || fail "an unset wait at a 3600 s ceiling is not 76 min (4560 s > 4530 s): $(cat "$GEN/janitor/janitor.env")"
grep -q 'SBX_JANITOR_WAIT_MINUTES unset or empty: 76 min.*re-run install-host.sh --janitor' "$TMP/out" || fail "the raise is not logged with the reinstall step: $(cat "$TMP/out")"
run_setup export SBX_IDLE_CEILING_S=3600 SBX_JANITOR_WAIT_MINUTES= || fail 'an empty wait was not raised like an unset one'
grep -qx 'SBX_JANITOR_AGE=4560' "$GEN/janitor/janitor.env" || fail 'an empty wait at a 3600 s ceiling is not 76 min'
run_setup export SBX_TOKEN_TTL_MINUTES=60 || fail 'an unset wait was not raised for a 60 min token lifetime'
grep -qx 'SBX_JANITOR_AGE=5460' "$GEN/janitor/janitor.env" || fail 'an unset wait at TTL 60 is not 91 min (5460 s > 5430 s)'
run_setup export SBX_MODES_ALLOWED=per-exec,lease SBX_IDLE_CEILING_S=3600 SBX_JANITOR_WAIT_MINUTES=76 ||
  fail 'a 76 min wait (4560 s > 4530 s) was refused'
grep -qx 'SBX_JANITOR_AGE=4560' "$GEN/janitor/janitor.env" || fail 'SBX_JANITOR_WAIT_MINUTES=76 is not 4560 s'
run_setup export SBX_MODES_ALLOWED=per-exec SBX_IDLE_CEILING_S=86400 || fail 'the 86400 s ceiling was refused with per-exec only'
grep -qx 'SBX_JANITOR_AGE=3600' "$GEN/janitor/janitor.env" || fail 'per-exec only, the ceiling moved the janitor wait'
run_setup true || fail 'the run back to the defaults failed'
pass 'the idle ceiling is at most 86400 s; with a lease mode an unset janitor wait is raised past TTL + 30 s + the ceiling, and an explicit one must exceed it'

# 4e. An API CA (SBX_API_CA_FILE) for a Route certificate the host does not trust: bundled, then
# dropped from the bundle when unset again.
run_setup export SBX_API_CA_FILE="$GEN/attach-ca.crt" || fail 'a run with SBX_API_CA_FILE failed'
cmp -s "$GEN/attach-ca.crt" "$GEN/janitor/api-ca.crt" || fail 'SBX_API_CA_FILE is not bundled as api-ca.crt'
[[ "$(mode "$GEN/janitor/api-ca.crt")" == 600 ]] || fail 'api-ca.crt is not 0600'
run_setup true || fail 'the run without SBX_API_CA_FILE failed'
[[ ! -e "$GEN/janitor/api-ca.crt" ]] || fail 'a dropped SBX_API_CA_FILE leaves api-ca.crt in the bundle'
pass 'SBX_API_CA_FILE is bundled as api-ca.crt, and removed when unset'

# 5. Removing a worker revokes exactly it (with an explicit null patch, not apply pruning: the mock
# merges, as server-side apply keeps keys it did not set).
: >"$MOCK_LOG"
run_setup export SBX_WORKERS=sbx_default SBX_TEMPLATES_FILE="$TMP/one.json" || fail 'shrinking run failed'
[[ -z "$(secret_val moca-relay-sandbox-tokens sbx_py312)" ]] || fail 'sbx_py312 token not revoked'
[[ -n "$(secret_val moca-relay-sandbox-tokens sbx_default)" ]] || fail 'sbx_default token lost'
[[ ! -d "$GEN/workers/sbx_py312" ]] || fail 'stale worker bundle kept'
cm sbx-settings SH_SANDBOX_TEMPLATES | jq -e 'length == 1' >/dev/null || fail 'templates not narrowed'
grep -qE 'kubectl patch secret moca-relay-sandbox-tokens' "$MOCK_LOG" ||
  fail 'no kubectl patch secret call for moca-relay-sandbox-tokens (revocation not explicit)'
pass 'dropping a worker revokes its token and deletes its bundle (via explicit null patch)'

# 6. From 1a: the static client-token Secrets and bundles, and moca-relay's harness exec token, go.
printf '%s\n' '{"kind":"Secret","metadata":{"name":"sbx-relay-clients"},"data":{}}' >"$MOCK_STATE/secret-sbx-relay-clients.json"
printf '%s\n' '{"kind":"Secret","metadata":{"name":"sbx-relay-client-keys"},"data":{}}' >"$MOCK_STATE/secret-sbx-relay-client-keys.json"
mkdir -p "$GEN/clients/alice" && printf 'SBX_TOKEN=x\n' >"$GEN/clients/alice/client.env"
relay_tok="$(secret_val moca-relay SH_RELAY_TOKEN)"
jq --arg t "$(printf '%064d' 5 | base64 | tr -d '\n')" '.data.MOCA_RELAY_EXEC_TOKEN = $t' \
  "$MOCK_STATE/secret-moca-relay.json" >"$TMP/relay.json" && mv "$TMP/relay.json" "$MOCK_STATE/secret-moca-relay.json"
# A run that fails before the new relay is rolled out keeps the exec token: the 1a relay's template
# still requires it, and a pod restarted meanwhile would not start without it. The client-token
# Secrets may go at once: the 1a relay reads them through an optional reference.
: >"$MOCK_LOG"
! run_setup export MOCK_ROLLOUT_FAIL=deployment/sandbox-relay || fail 'a failed relay rollout was reported as success'
has_key moca-relay MOCA_RELAY_EXEC_TOKEN || fail 'the exec token was removed before the new relay rolled out'
! grep -q 'kubectl patch secret moca-relay ' "$MOCK_LOG" || fail 'moca-relay was patched although the relay rollout failed'
cp "$MOCK_LOG" "$TMP/failed-run.log"
: >"$MOCK_LOG"
run_setup true || fail 'the run over a 1a namespace failed'
awk '/^kubectl rollout status deployment\/sandbox-relay /{r = NR} /^kubectl patch secret moca-relay /{p = NR} END {exit !(r && p > r)}' "$MOCK_LOG" ||
  fail 'the exec token was not removed after the relay rollout succeeded'
[[ ! -f "$MOCK_STATE/secret-sbx-relay-clients.json" && ! -f "$MOCK_STATE/secret-sbx-relay-client-keys.json" ]] ||
  fail 'the 1a client-token Secrets were kept'
grep -qx 'kubectl delete secret sbx-relay-clients -n moca-sbx-test' "$TMP/failed-run.log" || fail 'sbx-relay-clients not deleted by name'
grep -qx 'kubectl delete secret sbx-relay-client-keys -n moca-sbx-test' "$TMP/failed-run.log" || fail 'sbx-relay-client-keys not deleted by name'
[[ ! -d "$GEN/clients" ]] || fail 'the 1a client bundles were kept'
! has_key moca-relay MOCA_RELAY_EXEC_TOKEN || fail 'the 1a harness exec token is still in moca-relay'
grep -q 'kubectl patch secret moca-relay -n moca-sbx-test --type=merge' "$MOCK_LOG" || fail 'the exec token was not removed with an explicit null patch'
[[ "$(secret_val moca-relay SH_RELAY_TOKEN)" == "$relay_tok" ]] || fail 'removing the exec token changed SH_RELAY_TOKEN'
! grep -qF "$(printf '%064d' 5)" "$MOCK_LOG" "$TMP/out" || fail 'the old exec token reached argv or the log'
: >"$MOCK_LOG"
run_setup true || fail 'the run after the 1a cleanup failed'
! grep -qE 'kubectl (delete|patch) secret' "$MOCK_LOG" || fail 'a clean namespace still deletes or patches something'
pass 'a 1a namespace loses its client-token Secrets and bundles, and the exec token only once the new relay is up'

# 7. Operator certificates: an issued exec certificate stops advertising a CA, and the API Route takes its own.
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Example Test CA' -keyout "$TMP/ca.key" -out "$TMP/ca.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj '/CN=sbx.apps.example.invalid' -keyout "$TMP/leaf.key" -out "$TMP/leaf.csr" >/dev/null 2>&1
openssl x509 -req -in "$TMP/leaf.csr" -CA "$TMP/ca.crt" -CAkey "$TMP/ca.key" -CAcreateserial -days 2 -out "$TMP/leaf.crt" >/dev/null 2>&1
: >"$MOCK_LOG"
run_setup export SBX_EXEC_TLS_CERT="$TMP/leaf.crt" SBX_EXEC_TLS_KEY="$TMP/leaf.key" \
  SBX_API_TLS_CERT="$TMP/leaf.crt" SBX_API_TLS_KEY="$TMP/leaf.key" || fail 'the run with operator certificates failed'
! jq -e '.data | has("SH_SANDBOX_EXEC_CA")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null ||
  fail 'an issued exec certificate still advertises a CA'
P="$MOCK_STATE/route-sbx-api-patch.json"
jq -e '.spec.tls.certificate | contains("BEGIN CERTIFICATE")' "$P" >/dev/null || fail 'the API Route has no certificate'
jq -e '.spec.tls.key | contains("PRIVATE KEY")' "$P" >/dev/null || fail 'the API Route has no key'
grep -q 'kubectl patch route sbx-api .*--patch-file=' "$MOCK_LOG" || fail 'the API Route key was not patched from a file'
render
! grep -q 'PRIVATE KEY' "$TMP/render.yaml" "$GEN/kustomization.yaml" || fail 'the API key is in the applied overlay (and so in last-applied-configuration)'
! grep -rq 'PRIVATE KEY' "$GEN" || fail 'the API key was left on disk under .generated'
leaf_key_line="$(sed -n 2p "$TMP/leaf.key")"
! grep -qF "$leaf_key_line" "$MOCK_LOG" "$TMP/out" || fail 'the API key reached argv or the log'
run_setup true || fail 'the run back to the router certificate failed'
[[ "$(jq -c .spec.tls "$P")" == '{"certificate":null,"key":null}' ]] || fail 'a dropped API certificate stays on the Route'
pass 'an issued exec certificate advertises no CA; the API Route takes an operator certificate by a patch, never the overlay'

# 8. A token that reads back empty is never written into a bundle as `SANDBOX_TOKEN=`.
! run_setup export MOCK_BLANK_GET=moca-relay-sandbox-tokens || fail 'wrote a worker bundle with an empty token'
grep -q 'no token for worker sbx_default' "$TMP/out" || fail 'the empty-worker-token refusal does not name the id'
! grep -qx 'SANDBOX_TOKEN=' "$GEN/workers/sbx_default/worker.env" || fail 'worker bundle holds SANDBOX_TOKEN='
pass 'refuses, naming the id and no value, when a worker token reads back empty'

# 9. A failing `kubectl get` of a route certificate stops the run; it never reads as "no Secret",
# which would mint a new self-signed certificate and break the CA in every bundle already out.
run_setup true || fail 're-populate run failed'
before_tls="$(jq -S . "$MOCK_STATE/secret-moca-relay-tls.json")"
: >"$MOCK_LOG"
! run_setup export MOCK_FAIL_GET=moca-relay-tls || fail 'carried on past a failing kubectl get of moca-relay-tls'
! grep -q 'kubectl create secret tls moca-relay-tls' "$MOCK_LOG" || fail 'minted a new certificate after a failing kubectl get'
! grep -q 'kubectl apply -k' "$MOCK_LOG" || fail 'applied the stack after a failing kubectl get'
! grep -q 'self-signed one' "$TMP/out" || fail 'claimed to issue a self-signed certificate after a failing kubectl get'
[[ "$(jq -S . "$MOCK_STATE/secret-moca-relay-tls.json")" == "$before_tls" ]] || fail 'moca-relay-tls changed after a failing kubectl get'
pass 'a failing kubectl get of a route certificate fails the run and mints nothing'

# 10. An image pinned by digest: newName drops any tag (repo:tag@sha256:... renders invalid otherwise),
# and a registry port is not mistaken for a tag.
D="sha256:$(printf '%064d' 1)"
run_setup export SBX_IMAGE="ghcr.io/example/moca:sbx-1b@$D" || fail 'run with repo:tag@digest failed'
grep -qx '    newName: ghcr.io/example/moca' "$K" || fail "newName keeps the tag: $(grep newName "$K")"
grep -qx "    digest: $D" "$K" || fail 'digest not set'
! grep -q 'newTag' "$K" || fail 'newTag set alongside a digest'
render
grep -q "image: ghcr.io/example/moca@$D" "$TMP/render.yaml" || fail 'the digest-pinned image does not render as repo@digest'
run_setup export SBX_IMAGE="registry.example.invalid:5000/moca@$D" || fail 'run with host:port/repo@digest failed'
grep -qx '    newName: registry.example.invalid:5000/moca' "$K" || fail "newName lost the registry port: $(grep newName "$K")"
pass 'a digest-pinned image renders newName without the tag (and keeps a registry port)'

# 11. A failing `kubectl get` of moca-relay after the relay rolled fails the run; it never reads as
# "no exec token" and reports success with MOCA_RELAY_EXEC_TOKEN still in place.
rm -f "$MOCK_STATE/relay-rolled"
! run_setup export MOCK_FAIL_GET_LATE=moca-relay || fail 'carried on past a failing kubectl get of moca-relay'
! grep -q 'SBX0 ready' "$TMP/out" || fail 'reported ready after a failing kubectl get of moca-relay'
rm -f "$MOCK_STATE/relay-rolled"
pass 'a failing kubectl get of moca-relay in the exec-token cleanup fails the run'

# 12. A renewed attach or exec certificate rolls the relay: ghostunnel reads its certificate only at start.
openssl req -newkey rsa:2048 -nodes -subj '/CN=sbx.apps.example.invalid' -keyout "$TMP/leaf2.key" -out "$TMP/leaf2.csr" >/dev/null 2>&1
openssl x509 -req -in "$TMP/leaf2.csr" -CA "$TMP/ca.crt" -CAkey "$TMP/ca.key" -CAcreateserial -days 2 -out "$TMP/leaf2.crt" >/dev/null 2>&1
for pair in ATTACH EXEC; do
  run_setup export "SBX_${pair}_TLS_CERT=$TMP/leaf.crt" "SBX_${pair}_TLS_KEY=$TMP/leaf.key" || fail "the run with a $pair certificate failed"
  render
  h1="$(pod_hash sandbox-relay)"
  run_setup export "SBX_${pair}_TLS_CERT=$TMP/leaf2.crt" "SBX_${pair}_TLS_KEY=$TMP/leaf2.key" || fail "the run with a renewed $pair certificate failed"
  render
  [[ "$(pod_hash sandbox-relay)" != "$h1" ]] || fail "a renewed $pair certificate does not roll the relay"
done
pass 'a renewed attach or exec certificate moves the settings hash, so the relay rolls'

# 13. A moca-mu1 setup.sh did not write is refused: an SBX stack never signs with a MOCA control
# plane's key. One written before the label existed is adopted when sbx-token-keys already publishes it.
saved="$TMP/state-saved"
rm -rf "$saved"
cp -R "$MOCK_STATE" "$saved"
jq 'del(.metadata.labels)' "$MOCK_STATE/secret-moca-mu1.json" >"$TMP/mu1" && mv "$TMP/mu1" "$MOCK_STATE/secret-moca-mu1.json"
run_setup true || fail 'refused the pre-label moca-mu1 whose key sbx-token-keys already publishes'
[[ "$(secret_val moca-mu1 SH_SESSION_TOKEN_PRIVATE_KEY)" == "$priv" ]] || fail 'adopting the pre-label moca-mu1 rotated it'
jq -e '.metadata.labels["sbx.moca.dev/setup"] == "true"' "$MOCK_STATE/secret-moca-mu1.json" >/dev/null || fail 'the adopted moca-mu1 was not labelled'
openssl genpkey -algorithm ed25519 -outform DER -out "$TMP/foreign.der" 2>/dev/null
jq -n --arg k "$(base64 <"$TMP/foreign.der" | tr -d '\n' | base64 | tr -d '\n')" \
  '{apiVersion:"v1",kind:"Secret",metadata:{name:"moca-mu1"},data:{SH_SESSION_TOKEN_PRIVATE_KEY:$k}}' >"$MOCK_STATE/secret-moca-mu1.json"
before_keys="$(jq -S . "$MOCK_STATE/secret-sbx-token-keys.json")"
: >"$MOCK_LOG"
! run_setup true || fail 'signed with a moca-mu1 that setup.sh did not create'
grep -q 'moca-mu1 exists but was not created by deploy/sbx/setup.sh' "$TMP/out" || fail 'the foreign moca-mu1 refusal does not say why'
! grep -q 'kubectl apply -k' "$MOCK_LOG" || fail 'applied the stack with a foreign moca-mu1'
[[ "$(jq -S . "$MOCK_STATE/secret-sbx-token-keys.json")" == "$before_keys" ]] || fail 'published the foreign key'
rm -rf "$MOCK_STATE"
mv "$saved" "$MOCK_STATE"
pass 'refuses a moca-mu1 it did not create, and adopts its own from before the label'

# 14. Egress credentials (SBX0.2b, spec §4.3) behind SBX_EGRESS_CREDENTIALS=1.
reset_state() { rm -rf "$MOCK_STATE" "$GEN"; mkdir -p "$MOCK_STATE"; : >"$MOCK_LOG"; }
# A Secret's raw value (no trailing-newline stripping), for recomputing the settings hash.
raw_val() { jq -r --arg k "$2" '.data[$k] // empty' "$MOCK_STATE/secret-$1.json" | base64 --decode; }
# The set of Secret names ever applied, and the ConfigMap keys: what "the applied object set" means here.
applied_names() { awk '{print $1, $2}' "$MOCK_STATE/applies.log" | sort -u | tr '\n' ';'; }

# 13b. The oidc identity provider (docs/operate/oidc-login.md): the settings the base's env
# wiring reads, the oidc: subject grammar, no GitHub client id required, and the settings hash
# stamped (the pod rolls). The client secret never appears: it is the operator's moca-oidc Secret,
# untouched.
reset_state
( base_env; unset SBX_GITHUB_CLIENT_ID
  export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid/oidc/endpoint/default \
    SBX_OIDC_CLIENT_ID=0123456789abcdef SBX_OIDC_REDIRECT_URI=https://sbx-api.apps.example.invalid/v1/auth/oidc/callback \
    SBX_OIDC_SCOPE='openid email profile' SBX_ALLOWED_SUBJECTS='oidc:ghe@us.ibm.com,github:1' \
    SBX_ADMIN_SUBJECTS=oidc:ghe@us.ibm.com
  bash "$SETUP" ) >"$TMP/out" 2>&1 || { cat "$TMP/out" >&2; fail 'the oidc run failed (with SBX_GITHUB_CLIENT_ID unset)'; }
[[ "$(cm moca-settings SH_IDENTITY_PROVIDER)" == oidc ]] || fail 'oidc provider not written'
[[ "$(cm moca-settings SH_OIDC_ISSUER)" == https://idp.example.invalid/oidc/endpoint/default ]] || fail 'oidc issuer not written'
[[ "$(cm moca-settings SH_OIDC_CLIENT_ID)" == 0123456789abcdef ]] || fail 'oidc client id not written'
[[ "$(cm moca-settings SH_OIDC_REDIRECT_URI)" == https://sbx-api.apps.example.invalid/v1/auth/oidc/callback ]] || fail 'oidc redirect URI not written'
[[ "$(cm moca-settings SH_OIDC_SCOPE)" == 'openid email profile' ]] || fail 'oidc scope not written'
jq -e '.data | has("SH_GITHUB_CLIENT_ID") and (.SH_GITHUB_CLIENT_ID == "")' "$MOCK_STATE/configmap-moca-settings.json" >/dev/null ||
  fail 'an oidc deployment must write an empty SH_GITHUB_CLIENT_ID (the base reads the key unconditionally)'
[[ "$(cm sbx-settings SH_ALLOWED_SUBJECTS)" == 'oidc:ghe@us.ibm.com,github:1' ]] || fail 'oidc allowed subjects not written'
[[ "$(cm moca-settings SH_ADMIN_SUBJECTS)" == oidc:ghe@us.ibm.com ]] || fail 'oidc admin subject not written'
# The client address behind the Route (#937): the per-source login bound keys on the X-Forwarded-For
# entry the Route appends, so the hop count defaults to 1 there, and an empty bound is the control
# plane's default (20).
[[ "$(cm moca-settings SH_TRUSTED_PROXY_HOPS)" == 1 ]] || fail 'an oidc deployment must write SH_TRUSTED_PROXY_HOPS=1 (the Route appends X-Forwarded-For)'
jq -e '.data | has("SH_OIDC_MAX_PENDING_PER_SOURCE") and (.SH_OIDC_MAX_PENDING_PER_SOURCE == "")' "$MOCK_STATE/configmap-moca-settings.json" >/dev/null ||
  fail 'an oidc deployment must write SH_OIDC_MAX_PENDING_PER_SOURCE, empty by default (the control plane default)'
render
oidc_cp_hash="$(pod_hash moca-control-plane)"
[[ "$oidc_cp_hash" =~ ^[0-9a-f]{16}$ ]] || fail 'the oidc run stamps no settings hash'
# Every non-optional configMapKeyRef the rendered control plane reads must exist in what setup.sh
# wrote (review #851: the empty SH_GITHUB_CLIENT_ID bug was exactly a key the base reads
# unconditionally that the oidc path did not write; this would have caught it).
KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json 2>/dev/null | jq -s . >"$TMP/render.json"
for ref in $(jq -r '.[] | select(.kind == "Deployment" and .metadata.name == "moca-control-plane")
    | .spec.template.spec.containers[].env[]?.valueFrom.configMapKeyRef // empty
    | select((.optional // false) | not) | "\(.name)/\(.key)"' "$TMP/render.json" | sort -u); do
  jq -e --arg k "${ref#*/}" '.data | has($k)' "$MOCK_STATE/configmap-${ref%/*}.json" >/dev/null ||
    fail "the control plane reads $ref non-optionally, but setup.sh wrote no such key"
done
pass 'an oidc deployment writes the identity settings, oidc: subjects and no GitHub client id'

# The group-claim keys (#1282): written when set, pruned when not (the run above set none).
for k in SH_OIDC_GROUP_CLAIM SH_OIDC_ENROLL_GROUP; do
  jq -e --arg k "$k" '.data | has($k) | not' "$MOCK_STATE/configmap-moca-settings.json" >/dev/null ||
    fail "an oidc run with no group settings must not write $k"
done
reset_state
( base_env; unset SBX_GITHUB_CLIENT_ID
  export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid/oidc/endpoint/default \
    SBX_OIDC_CLIENT_ID=0123456789abcdef SBX_OIDC_REDIRECT_URI=https://sbx-api.apps.example.invalid/v1/auth/oidc/callback \
    SBX_ALLOWED_SUBJECTS='oidc:ghe@us.ibm.com' \
    SBX_OIDC_GROUP_CLAIM=groups2 SBX_OIDC_ENROLL_GROUP=rossoctl
  bash "$SETUP" ) >"$TMP/out" 2>&1 || { cat "$TMP/out" >&2; fail 'the oidc group-claim run failed'; }
[[ "$(cm moca-settings SH_OIDC_GROUP_CLAIM)" == groups2 ]] || fail 'oidc group claim not written'
[[ "$(cm moca-settings SH_OIDC_ENROLL_GROUP)" == rossoctl ]] || fail 'oidc enroll group not written'
pass 'oidc group-claim settings: written when set, absent when not'
# A group without its claim, or a name with a space, is refused before anything applies.
reset_state
refuse_each reset_state "export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid SBX_OIDC_CLIENT_ID=c SBX_OIDC_REDIRECT_URI=https://sbx-api.apps.example.invalid/cb " \
  'SBX_OIDC_ENROLL_GROUP=rossoctl => needs SBX_OIDC_GROUP_CLAIM' \
  "export SBX_OIDC_GROUP_CLAIM=groups2 SBX_OIDC_ENROLL_GROUP='rosso ctl' => must be a single printable token"
pass 'the oidc group-claim knobs are refused before anything applies: a group without its claim, a name with a space'

# 13b'. The two #937 knobs set: written as given; and both reach the control plane's env (the base
# reads them as optional keys of moca-settings).
reset_state
( base_env; unset SBX_GITHUB_CLIENT_ID
  export SBX_IDENTITY_PROVIDER=oidc SBX_OIDC_ISSUER=https://idp.example.invalid/oidc/endpoint/default \
    SBX_OIDC_CLIENT_ID=0123456789abcdef SBX_OIDC_REDIRECT_URI=https://sbx-api.apps.example.invalid/v1/auth/oidc/callback \
    SBX_ALLOWED_SUBJECTS='oidc:user1' SBX_TRUSTED_PROXY_HOPS=2 SBX_OIDC_MAX_PENDING_PER_SOURCE=0
  bash "$SETUP" ) >"$TMP/out" 2>&1 || { cat "$TMP/out" >&2; fail 'the oidc run with the hop count and the bound set failed'; }
[[ "$(cm moca-settings SH_TRUSTED_PROXY_HOPS)" == 2 ]] || fail 'SBX_TRUSTED_PROXY_HOPS=2 not written'
[[ "$(cm moca-settings SH_OIDC_MAX_PENDING_PER_SOURCE)" == 0 ]] || fail 'SBX_OIDC_MAX_PENDING_PER_SOURCE=0 not written'
render
KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json 2>/dev/null | jq -s . >"$TMP/render.json"
for k in SH_TRUSTED_PROXY_HOPS SH_OIDC_MAX_PENDING_PER_SOURCE; do
  jq -e --arg k "$k" '.[] | select(.kind == "Deployment" and .metadata.name == "moca-control-plane")
      | .spec.template.spec.containers[].env[]? | select(.name == $k) | .valueFrom.configMapKeyRef.name == "moca-settings"' \
    "$TMP/render.json" >/dev/null || fail "the rendered control plane does not read $k from moca-settings"
done
pass 'an oidc deployment writes SH_TRUSTED_PROXY_HOPS and SH_OIDC_MAX_PENDING_PER_SOURCE, and the control plane reads them'

# 13b''. On a github deployment the two oidc-only knobs are ignored, with a warning naming each, and
# written nowhere (the default github run above warns about neither).
reset_state
run_setup export SBX_TRUSTED_PROXY_HOPS=2 SBX_OIDC_MAX_PENDING_PER_SOURCE=5 ||
  { cat "$TMP/out" >&2; fail 'the github run with the oidc-only knobs set failed'; }
for k in SBX_TRUSTED_PROXY_HOPS SBX_OIDC_MAX_PENDING_PER_SOURCE; do
  grep -q "WARNING: $k is set but ignored: the identity provider is github" "$TMP/out" ||
    fail "a github run with $k set does not warn that it is ignored"
done
jq -e '.data | (has("SH_TRUSTED_PROXY_HOPS") or has("SH_OIDC_MAX_PENDING_PER_SOURCE")) | not' "$MOCK_STATE/configmap-moca-settings.json" >/dev/null ||
  fail 'a github run must not write the oidc-only keys, set or not'
pass 'a github deployment warns about the oidc-only knobs and writes neither'

# 13c. SBX_STORAGE_CLASS: one class on every claim this run renders. The base shape (no store, no
# egress) patches only the redis StatefulSet's volumeClaimTemplates -- a patch naming an absent PVC
# would fail the kustomize build, so a successful render of each shape is itself part of the claim.
reset_state
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd ||
  { cat "$TMP/out" >&2; fail 'the SBX_STORAGE_CLASS run failed'; }
render
KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json 2>/dev/null | jq -s . >"$TMP/render.json"
[[ "$(jq -r '.[] | select(.kind == "StatefulSet" and .metadata.name == "redis") | .spec.volumeClaimTemplates[0].spec.storageClassName' "$TMP/render.json" 2>/dev/null)" == ocs-storagecluster-ceph-rbd ]] ||
  fail 'SBX_STORAGE_CLASS did not reach the redis volumeClaimTemplates'
jq -e '.[] | select(.kind == "PersistentVolumeClaim")' "$TMP/render.json" >/dev/null 2>&1 &&
  fail 'the base shape renders a PVC (nothing to carry SBX_STORAGE_CLASS)' || true
# The store and egress components on: both PVCs carry the class, and the build still renders
# (each patch target exists in this shape).
reset_state
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 ||
  { cat "$TMP/out" >&2; fail 'the SBX_STORAGE_CLASS run with store and egress failed'; }
render
KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json 2>/dev/null | jq -s . >"$TMP/render.json"
for pvc in moca-sbx-templates moca-sbx-credentials; do
  [[ "$(jq -r --arg n "$pvc" '.[] | select(.kind == "PersistentVolumeClaim" and .metadata.name == $n) | .spec.storageClassName' "$TMP/render.json" 2>/dev/null)" == ocs-storagecluster-ceph-rbd ]] ||
    fail "SBX_STORAGE_CLASS did not reach the $pvc PVC"
done
pass 'SBX_STORAGE_CLASS lands on the redis templates and every PVC the run renders'

# 13c-bis. SBX_TEMPLATE_STORAGE_CLASS: the store's own class. A multi-zone cluster puts only the
# store on a WaitForFirstConsumer class (both block claims then bind in the pod's zone) without
# moving the claims that already exist onto it. Unset, it follows SBX_STORAGE_CLASS as before.
reset_state
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORAGE_CLASS=metro-class SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 ||
  { cat "$TMP/out" >&2; fail 'the SBX_TEMPLATE_STORAGE_CLASS run failed'; }
render
KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json 2>/dev/null | jq -s . >"$TMP/render.json"
[[ "$(jq -r '.[] | select(.kind == "StatefulSet" and .metadata.name == "redis") | .spec.volumeClaimTemplates[0].spec.storageClassName' "$TMP/render.json" 2>/dev/null)" == ocs-storagecluster-ceph-rbd ]] ||
  fail 'SBX_TEMPLATE_STORAGE_CLASS leaked into the redis volumeClaimTemplates'
for pvc in moca-sbx-templates:metro-class moca-sbx-credentials:ocs-storagecluster-ceph-rbd; do
  [[ "$(jq -r --arg n "${pvc%%:*}" '.[] | select(.kind == "PersistentVolumeClaim" and .metadata.name == $n) | .spec.storageClassName' "$TMP/render.json" 2>/dev/null)" == "${pvc#*:}" ]] ||
    fail "SBX_TEMPLATE_STORAGE_CLASS gave ${pvc%%:*} the wrong class"
done
reset_state
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORE=1 ||
  { cat "$TMP/out" >&2; fail 'the store run without the template class failed'; }
render
KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json 2>/dev/null | jq -s . >"$TMP/render.json"
[[ "$(jq -r '.[] | select(.kind == "PersistentVolumeClaim" and .metadata.name == "moca-sbx-templates") | .spec.storageClassName' "$TMP/render.json" 2>/dev/null)" == ocs-storagecluster-ceph-rbd ]] ||
  fail 'an unset SBX_TEMPLATE_STORAGE_CLASS did not default to SBX_STORAGE_CLASS'
pass 'SBX_TEMPLATE_STORAGE_CLASS lands on the store PVC alone; unset, it follows SBX_STORAGE_CLASS'

# 13c-bis. The multi-zone warning: it fires only when a second block claim is rendered (egress
# credentials or combined) and the store's class binds Immediately. With one block claim an
# Immediate class is harmless, and a WaitForFirstConsumer class is the fix the warning names.
reset_state
printf 'Immediate\n' >"$MOCK_STATE/storageclass-metro-class.mode"
run_setup export SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 SBX_TEMPLATE_STORAGE_CLASS=metro-class ||
  { cat "$TMP/out" >&2; fail 'the Immediate-class store run failed'; }
grep -q 'WARNING: storage class metro-class' "$TMP/out" ||
  fail "the immediate-binding warning did not fire with a second block claim: $(tail -2 "$TMP/out")"
reset_state
printf 'WaitForFirstConsumer\n' >"$MOCK_STATE/storageclass-metro-class.mode"
run_setup export SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 SBX_TEMPLATE_STORAGE_CLASS=metro-class ||
  { cat "$TMP/out" >&2; fail 'the WaitForFirstConsumer store run failed'; }
! grep -q 'WARNING: storage class metro-class' "$TMP/out" ||
  fail 'a WaitForFirstConsumer store class warned about zones'
# Egress credentials off: the store is the only block claim, so an Immediate class changes nothing.
reset_state
printf 'Immediate\n' >"$MOCK_STATE/storageclass-metro-class.mode"
run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_STORAGE_CLASS=metro-class ||
  { cat "$TMP/out" >&2; fail 'the store-only run failed'; }
! grep -q 'WARNING: storage class metro-class' "$TMP/out" ||
  fail 'a single block claim warned about zones'
pass 'the immediate-binding warning fires only with a second block claim; WaitForFirstConsumer and a single claim stay quiet'

# 13c'. The knob against a deployment that already exists: a live redis StatefulSet's
# volumeClaimTemplates are immutable (the API forbids the change in place), so a mismatching run
# is refused BEFORE anything is applied, and a matching one passes.
redis_sts_class() {
  jq -n --arg c "$1" '{apiVersion: "apps/v1", kind: "StatefulSet", metadata: {name: "redis"},
    spec: {volumeClaimTemplates: [{spec: (if $c == "" then {} else {storageClassName: $c} end)}],
      template: {spec: {containers: [{name: "redis", image: "docker.io/valkey/valkey:9-alpine"}]}}}}' \
    >"$MOCK_STATE/statefulset-redis.json"
}
reset_state
redis_sts_class 'ocs-storagecluster-ceph-rbd'
! run_setup export SBX_STORAGE_CLASS=another-class ||
  fail 'a differing class on an existing StatefulSet was not refused'
grep -q 'volumeClaimTemplates' "$TMP/out" && grep -q 'cannot be applied' "$TMP/out" ||
  fail "the immutable-templates refusal does not say why: $(tail -2 "$TMP/out")"
grep -q "another-class" "$TMP/out" || fail 'the refusal does not name the knob value'
reset_state
redis_sts_class ''
! run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd ||
  fail 'an unset live class with the knob set was not refused'
reset_state
redis_sts_class 'ocs-storagecluster-ceph-rbd'
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd ||
  { cat "$TMP/out" >&2; fail 'a matching class on an existing StatefulSet was refused'; }
# The reverse case (review round 2): the knob UNSET against a live class an earlier knob run
# set. The mock does not model server-side apply dropping a field its manager no longer owns, so
# asserting the pass would lock in the behaviour that is Forbidden on a real cluster -- this
# expects the refusal, naming the live class.
reset_state
redis_sts_class 'ocs-storagecluster-ceph-rbd'
! run_setup true || fail 'the knob unset against a live class was not refused'
grep -q "SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd" "$TMP/out" ||
  fail "the reverse refusal does not name the fix: $(tail -2 "$TMP/out")"
# Knob unset and no live class (a deployment from before the knob, the common case): passes.
reset_state
redis_sts_class ''
run_setup true || { cat "$TMP/out" >&2; fail 'the knob unset with no live class was refused'; }
pass 'SBX_STORAGE_CLASS against an existing redis StatefulSet: both mismatch directions refused before anything applies, match and no-class pass'

# 13c'''. The component claims (review round 3): PVC.spec.storageClassName is immutable once set,
# and the render's patches apply with the same field manager as the redis one, so a live claim this
# run renders pins the knob the same way -- refused before anything is applied, both directions.
# A claim with no class passes against a set knob (the one transition the API allows, nil -> set),
# and a claim this run does NOT render is neither patched nor read.
# $3: who set the class, as a client-side `apply -k` leaves it. `knob` (the default): an earlier
# SBX_STORAGE_CLASS run, so the class is in the last-applied-configuration annotation; `admission`:
# the DefaultStorageClass admission plugin filled it in at create, so it is on the claim but not in
# last-applied (#935). managedFields follow the same split (admission runs after the create
# computes them), so only `knob` gives kubectl-client-side-apply the class.
pvc_class() {
  jq -n --arg n "$1" --arg c "$2" --arg by "${3:-knob}" '
    ({apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: {name: $n},
      spec: ({accessModes: ["ReadWriteOnce"], resources: {requests: {storage: "1Gi"}}}
        + (if $by == "knob" and $c != "" then {storageClassName: $c} else {} end))} | tojson) as $last
    | {apiVersion: "v1", kind: "PersistentVolumeClaim",
       metadata: {name: $n, annotations: {"kubectl.kubernetes.io/last-applied-configuration": $last},
         managedFields: [{manager: "kubectl-client-side-apply", operation: "Update", fieldsType: "FieldsV1",
           fieldsV1: {"f:spec": ({"f:accessModes": {}, "f:resources": {"f:requests": {"f:storage": {}}}}
             + (if $by == "knob" and $c != "" then {"f:storageClassName": {}} else {} end))}}]},
       spec: (if $c == "" then {} else {storageClassName: $c} end)}' >"$MOCK_STATE/pvc-$1.json"
}
reset_state
pvc_class moca-sbx-templates old-class
! run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 ||
  fail 'a differing class on an existing PVC was not refused'
grep -q 'PVC moca-sbx-templates' "$TMP/out" && grep -q 'cannot be applied' "$TMP/out" ||
  fail "the immutable-claim refusal does not say why: $(tail -2 "$TMP/out")"
grep -q 'old-class' "$TMP/out" || fail 'the claim refusal does not name the live class'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the claim refusal changed something first'
reset_state
pvc_class moca-sbx-templates ocs-storagecluster-ceph-rbd
! run_setup export SBX_TEMPLATE_STORE=1 ||
  fail 'the knob unset against a live claim class was not refused'
grep -q 'SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd' "$TMP/out" ||
  fail "the claim reverse refusal does not name the fix: $(tail -2 "$TMP/out")"
# #935: a class the cluster's default StorageClass filled in (no knob run applied it, so sbx-setup's
# Apply does not own it) passes a knob-unset run: the apply leaves an unowned field alone.
reset_state
pvc_class moca-sbx-templates default-class admission
pvc_class moca-sbx-credentials default-class admission
run_setup export SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 ||
  { cat "$TMP/out" >&2; fail 'a knob-unset run was refused by a claim class the default StorageClass filled in (#935)'; }
grep -q "PVC moca-sbx-templates carries storageClassName 'default-class' that no SBX_STORAGE_CLASS run applied" "$TMP/out" ||
  fail "the kept admission-filled class is not logged: $(tail -2 "$TMP/out")"
# An annotation that is there but not valid JSON can't tell who set the class: refused, fail-closed,
# naming the claim and the fix, before anything is applied.
reset_state
pvc_class moca-sbx-templates default-class admission
jq '.metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"] = "{not json"' \
  "$MOCK_STATE/pvc-moca-sbx-templates.json" >"$TMP/pvc.json" && mv "$TMP/pvc.json" "$MOCK_STATE/pvc-moca-sbx-templates.json"
: >"$MOCK_LOG"
! run_setup export SBX_TEMPLATE_STORE=1 ||
  fail 'a knob-unset run passed a claim whose last-applied-configuration is not valid JSON'
grep -q 'PVC moca-sbx-templates' "$TMP/out" && grep -q 'not valid JSON' "$TMP/out" && grep -q 'SBX_STORAGE_CLASS=default-class' "$TMP/out" ||
  fail "the unparsable-annotation refusal does not name the claim, the cause and the fix: $(tail -2 "$TMP/out")"
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the unparsable-annotation refusal changed something first'
# ... and the same claim still pins a set knob to its class (it is immutable either way).
reset_state
pvc_class moca-sbx-templates default-class admission
! run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORE=1 ||
  fail 'a knob differing from an admission-filled claim class was not refused'
reset_state
pvc_class moca-sbx-templates ocs-storagecluster-ceph-rbd
pvc_class moca-sbx-credentials ocs-storagecluster-ceph-rbd
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 ||
  { cat "$TMP/out" >&2; fail 'matching classes on existing PVCs were refused'; }
reset_state
pvc_class moca-sbx-templates ''
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORE=1 ||
  { cat "$TMP/out" >&2; fail 'a classless existing PVC was refused against a set knob (nil -> set is allowed)'; }
# A claim this run does not render (store off, so moca-sbx-templates is absent from the render) is
# not read: no patch targets it, so a live class on it cannot be changed by this run either way.
reset_state
pvc_class moca-sbx-templates old-class
: >"$MOCK_LOG"
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd ||
  { cat "$TMP/out" >&2; fail 'the base-shape run was refused by a PVC it does not render'; }
! grep -q 'get pvc moca-sbx-templates' "$MOCK_LOG" ||
  fail 'the preflight read a PVC this run does not render'
pass 'SBX_STORAGE_CLASS against existing component PVCs: both mismatch directions refused before anything applies, match, classless and default-class-filled pass, unrendered claims unread'

# 13c-bis. The store's own knob against a live claim: it pins the store PVC while the other
# claims keep SBX_STORAGE_CLASS, and a mismatch either way is refused naming the template knob.
reset_state
pvc_class moca-sbx-templates metro-class
pvc_class moca-sbx-credentials ocs-storagecluster-ceph-rbd
run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORAGE_CLASS=metro-class SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 ||
  { cat "$TMP/out" >&2; fail 'the store on its own class beside a matching credentials claim was refused'; }
reset_state
pvc_class moca-sbx-templates old-class
! run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORAGE_CLASS=metro-class SBX_TEMPLATE_STORE=1 ||
  fail 'a differing template class on an existing store PVC was not refused'
grep -q 'SBX_TEMPLATE_STORAGE_CLASS=metro-class' "$TMP/out" ||
  fail "the store-class refusal does not name its knob: $(tail -2 "$TMP/out")"
# The knob unset falls back to SBX_STORAGE_CLASS; a live store class from an earlier template-knob
# run is then a mismatch, and the refusal names the template knob as the way to keep it.
reset_state
pvc_class moca-sbx-templates metro-class
! run_setup export SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd SBX_TEMPLATE_STORE=1 ||
  fail 'a store PVC on the template class passed a run with the template knob unset'
grep -q 'SBX_TEMPLATE_STORAGE_CLASS=metro-class' "$TMP/out" ||
  fail "the reverse store-class refusal does not name the fix: $(tail -2 "$TMP/out")"
pass 'SBX_TEMPLATE_STORAGE_CLASS pins the store claim alone: match passes, a mismatch either way is refused naming the template knob'


# 13c''. Combined renders its own third claim (moca-credentials, the harness's file credential
# store, pvc-credentials.yaml): the knob must reach it too, or a no-default-class cluster leaves
# it Pending and the control plane never rolls out (review #887).
reset_state
RWD="ghcr.io/example/moca-remote-worker@sha256:$(printf 'a%.0s' {1..64})"
MID="ghcr.io/example/moca@sha256:$(printf 'b%.0s' {1..64})"
GEN0="$GEN"; GEN="$REPO/deploy/sbx/.generated-moca-sbx-combined-test"
C=(eval "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_NAMESPACE=moca-sbx-combined-test SBX_SANDBOX_IMAGE=$RWD SBX_IMAGE=$MID SBX_STORAGE_CLASS=ocs-storagecluster-ceph-rbd")
run_setup "${C[@]}" || { cat "$TMP/out" >&2; fail 'the combined run with SBX_STORAGE_CLASS failed'; }
render
GEN="$GEN0"
KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json 2>/dev/null | jq -s . >"$TMP/render.json"
for pvc in moca-sbx-templates moca-credentials; do
  [[ "$(jq -r --arg n "$pvc" '.[] | select(.kind == "PersistentVolumeClaim" and .metadata.name == $n) | .spec.storageClassName' "$TMP/render.json" 2>/dev/null)" == ocs-storagecluster-ceph-rbd ]] ||
    fail "SBX_STORAGE_CLASS did not reach the combined $pvc PVC"
done
[[ "$(jq -r '.[] | select(.kind == "StatefulSet" and .metadata.name == "redis") | .spec.volumeClaimTemplates[0].spec.storageClassName' "$TMP/render.json" 2>/dev/null)" == ocs-storagecluster-ceph-rbd ]] ||
  fail 'SBX_STORAGE_CLASS did not reach the redis volumeClaimTemplates (combined)'
pass 'SBX_STORAGE_CLASS reaches combined'"'"'s own moca-credentials PVC beside the store and redis'

# 13c''''-combined. The same preflight on combined's own claim: a live moca-credentials with a
# differing class refuses the combined run before anything is applied (review round 3).
reset_state
pvc_class moca-credentials old-class
! run_setup "${C[@]}" ||
  fail 'a differing class on combined'"'"'s existing moca-credentials PVC was not refused'
grep -q 'PVC moca-credentials' "$TMP/out" || fail "the combined claim refusal does not name the PVC: $(tail -2 "$TMP/out")"
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the combined claim refusal changed something first'
pass 'SBX_STORAGE_CLASS against combined'"'"'s existing moca-credentials PVC: refused before anything applies'

# 14a. Off is byte-identical: the generated kustomization.yaml, both ConfigMaps, the applied object
# set and both hashes are today's, written out here as the golden copy (each recomputed from today's
# definition: the control plane's from every settings line it reads, the relay's from its two, each
# with the keyset and the two route certificates; the in-flight cap is the relay's alone, #1214).
reset_state
run_setup true || fail 'first run (egress off) failed'
HASH="$({
  printf '%s\n' 'SH_GITHUB_CLIENT_ID=Iv1.example' 'SH_ADMIN_SUBJECTS=github:1' 'SH_API_TOKEN_TTL_SECONDS=' 'SH_SESSION_TOKEN_TTL_SECONDS='
  printf '%s\n' 'SH_ALLOWED_SUBJECTS=github:1,github:2' "SH_SANDBOX_TEMPLATES=$(jq -c . "$TMP/templates.json")" \
    'SH_SANDBOX_EXEC_ENDPOINT=sbx-exec.apps.example.invalid:443' 'SH_SANDBOX_TOKEN_ISSUER=sbx-control-plane' \
    'SH_SANDBOX_LIFETIME_SECONDS=604800' 'SH_SANDBOX_MAX_LIFETIME_SECONDS=2592000' 'SH_SANDBOX_TOKEN_TTL_SECONDS=900' 'SH_SANDBOX_RETENTION_SECONDS=1209600' \
    'SH_SANDBOX_MAX_PER_SUBJECT=3' 'SH_SANDBOX_MAX_TOTAL=40' \
    'SH_SANDBOX_MODES_ALLOWED=per-exec,lease,lease+processes' 'SH_SANDBOX_IDLE_CEILING_S=1800' 'SH_SANDBOX_CACHE_DROP_CEILING_S=1800' "SH_SANDBOX_EXEC_CA=$(cat "$GEN/exec-ca.crt")"
  raw_val sbx-token-keys PUBLIC_KEYS
  raw_val moca-relay-tls tls.crt
  raw_val sbx-exec-tls tls.crt
  jq -cS '.data // {}' "$MOCK_STATE/secret-moca-mu1.json"
} | openssl dgst -sha256 -hex | awk '{print substr($NF, 1, 16)}')"
RELAY_HASH="$({
  printf '%s\n' 'SH_SANDBOX_TOKEN_ISSUER=sbx-control-plane' 'SH_SANDBOX_MAX_INFLIGHT=2'
  raw_val sbx-token-keys PUBLIC_KEYS
  raw_val moca-relay-tls tls.crt
  raw_val sbx-exec-tls tls.crt
} | openssl dgst -sha256 -hex | awk '{print substr($NF, 1, 16)}')"
expected_off_kustomization() {
  cat <<GOLD
# GENERATED by deploy/sbx/setup.sh on every run. Do not edit; gitignored.
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: moca-sbx-test
resources:
  - ../../k8s/overlays/ocp-sbx
patches:
  - target: { kind: Route, name: moca-relay }
    patch: |-
      - { op: replace, path: /spec/host, value: sbx-attach.apps.example.invalid }
  - target: { kind: Route, name: sbx-exec }
    patch: |-
      - { op: replace, path: /spec/host, value: sbx-exec.apps.example.invalid }
  - target: { kind: Route, name: sbx-api }
    patch: |-
      - { op: replace, path: /spec/host, value: sbx-api.apps.example.invalid }
  - target: { kind: Deployment, name: moca-control-plane }
    patch: |-
      - { op: add, path: /spec/template/metadata/annotations, value: { sbx.moca.dev/settings-hash: "$HASH" } }
  - target: { kind: Deployment, name: sandbox-relay }
    patch: |-
      - { op: add, path: /spec/template/metadata/annotations/sbx.moca.dev~1settings-hash, value: "$RELAY_HASH" }
images:
  - name: ghcr.io/rossoctl/moca
    newName: ghcr.io/example/moca
    newTag: sbx-1b
GOLD
}
diff <(expected_off_kustomization) "$K" >"$TMP/golden.diff" || { cat "$TMP/golden.diff" >&2; fail 'the generated kustomization.yaml with egress off is not today'"'"'s'; }
jq -e '.data | keys == ["SH_ADMIN_SUBJECTS","SH_API_TOKEN_TTL_SECONDS","SH_GITHUB_CLIENT_ID","SH_SESSION_TOKEN_TTL_SECONDS"]' \
  "$MOCK_STATE/configmap-moca-settings.json" >/dev/null || fail 'moca-settings keys changed with egress off'
jq -e '.data | keys == ["SH_ALLOWED_SUBJECTS","SH_SANDBOX_CACHE_DROP_CEILING_S","SH_SANDBOX_EXEC_CA","SH_SANDBOX_EXEC_ENDPOINT","SH_SANDBOX_IDLE_CEILING_S","SH_SANDBOX_LIFETIME_SECONDS","SH_SANDBOX_MAX_INFLIGHT","SH_SANDBOX_MAX_LIFETIME_SECONDS","SH_SANDBOX_MAX_PER_SUBJECT","SH_SANDBOX_MAX_TOTAL","SH_SANDBOX_MODES_ALLOWED","SH_SANDBOX_RETENTION_SECONDS","SH_SANDBOX_TEMPLATES","SH_SANDBOX_TOKEN_ISSUER","SH_SANDBOX_TOKEN_TTL_SECONDS"]' \
  "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null || fail 'sbx-settings keys changed with egress off'
[[ "$(applied_names)" == 'configmap moca-settings;configmap sbx-settings;secret moca-mu1;secret moca-redis;secret moca-relay;secret moca-relay-sandbox-tokens;secret moca-relay-tls;secret sbx-exec-tls;secret sbx-token-keys;' ]] ||
  fail "the applied object set changed with egress off: $(applied_names)"
[[ ! -e "$MOCK_STATE/secret-sbx-egress.json" && ! -e "$GEN/egress" ]] || fail 'egress off left an sbx-egress Secret or bundle'
! grep -q 'sbx-egress' "$MOCK_LOG" || fail 'egress off touched sbx-egress'
cp "$K" "$TMP/off-kustomization.yaml"
run_setup export SBX_EGRESS_CREDENTIALS=0 SBX_EGRESS_HOSTS=ignored-while-off || fail 'SBX_EGRESS_CREDENTIALS=0 failed'
cmp -s "$TMP/off-kustomization.yaml" "$K" || fail 'SBX_EGRESS_CREDENTIALS=0 differs from unset'
pass 'egress off (unset or 0): kustomization.yaml, ConfigMaps, applied objects and both hashes are byte-identical to today'"'"'s'

# 14b. On: the KEK and one token per host in sbx-egress, generated once and kept; the bundle; the overlay.
EG=(export SBX_EGRESS_CREDENTIALS=1)
run_setup "${EG[@]}" || fail 'first egress run failed'
jq -e '.metadata.labels["sbx.moca.dev/setup"] == "true"' "$MOCK_STATE/secret-sbx-egress.json" >/dev/null || fail 'sbx-egress is not labelled'
kek="$(secret_val sbx-egress SH_CREDENTIAL_KEK)"
[[ "$(printf '%s' "$kek" | base64 --decode | wc -c | tr -d ' ')" == 32 && "$kek" != *$'\n'* ]] || fail 'SH_CREDENTIAL_KEK is not one line of base64 for 32 bytes'
etok="$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM)"
[[ "$etok" =~ ^[0-9a-f]{64}$ ]] || fail 'no 64-hex token for the default host kvm'
[[ "$(jq -r '.data | keys | join(",")' "$MOCK_STATE/secret-sbx-egress.json")" == SH_CREDENTIAL_KEK,SH_EGRESS_TOKEN_KVM ]] || fail 'sbx-egress holds more than the KEK and kvm'"'"'s token'
[[ "$(cm sbx-settings SH_EGRESS_HOSTS)" == '[{"id":"kvm","workers":["sbx_default","sbx_py312"]}]' ]] ||
  fail "the default host is not kvm owning every worker: $(cm sbx-settings SH_EGRESS_HOSTS)"
! jq -e '.data | has("SH_EGRESS_CREDENTIAL_TTL_SECONDS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null || fail 'a TTL was written without being set'
! has_key moca-mu1 SH_CREDENTIAL_KEK || fail 'the KEK went into moca-mu1'
EB="$GEN/egress/kvm"
[[ "$(cat "$EB/egress.env")" == 'MOCA_EGRESS_CREDENTIALS_URL=https://sbx-api.apps.example.invalid' ]] || fail "egress.env: $(cat "$EB/egress.env")"
[[ "$(cat "$EB/egress.token")" == "$etok" && "$(wc -c <"$EB/egress.token" | tr -d ' ')" == 64 ]] || fail 'egress.token is not the token alone (64 bytes, no newline)'
[[ "$(mode "$GEN/egress/kvm")" == 700 && "$(mode "$EB/egress.env")" == 600 && "$(mode "$EB/egress.token")" == 600 ]] || fail 'egress bundle modes are not 0700/0600'
[[ ! -e "$EB/api-ca.crt" ]] || fail 'an API CA was bundled although SBX_API_CA_FILE is unset'
! grep -qF "$etok" "$EB/egress.env" || fail 'the host token is in egress.env'
grep -q "egress bundle: $GEN/egress/kvm" "$TMP/out" || fail 'the log does not name the egress bundle'
grep -q 'install-host.sh --egress' "$TMP/out" || fail 'the log does not name the copy-and-run step'
[[ "$(grep -c '^secret sbx-egress ' "$MOCK_STATE/applies.log")" -ge 1 && "$(grep '^secret sbx-egress ' "$MOCK_STATE/applies.log" | sort -u | wc -l | tr -d ' ')" == 1 ]] ||
  fail 'an apply of sbx-egress omits a key (server-side apply would prune it)'
for v in "$kek" "$etok"; do
  ! grep -qF "$v" "$MOCK_LOG" "$TMP/out" || fail 'the KEK or a host token reached argv or the log'
done
grep -q 'components:' "$K" && grep -q -- '- ../../k8s/overlays/ocp-sbx/egress-credentials' "$K" || fail 'the generated overlay does not include the credentials component'
render
grep -q 'name: moca-sbx-credentials' "$TMP/render.yaml" || fail 'the PVC does not render'
[[ "$(pod_hash moca-control-plane)" != "$HASH" ]] || fail 'turning egress on did not move the settings hash'
pass 'on: sbx-egress holds the KEK and the kvm token (labelled, in every apply), the bundle is 0700/0600, nothing secret reaches argv or the log'

before="$(state_hash)"
h_on="$(pod_hash moca-control-plane)"
run_setup "${EG[@]}" || fail 'egress re-run failed'
[[ "$before" == "$(state_hash)" ]] || fail 'an egress re-run changed a Secret value'
render
[[ "$(pod_hash moca-control-plane)" == "$h_on" ]] || fail 'the settings hash moved on an egress re-run'
pass 'a re-run keeps the KEK, the tokens and the settings hash'

# A new token rolls the control plane: same settings, different sbx-egress data, different hash.
jq 'del(.data.SH_EGRESS_TOKEN_KVM)' "$MOCK_STATE/secret-sbx-egress.json" >"$TMP/eg.json" && mv "$TMP/eg.json" "$MOCK_STATE/secret-sbx-egress.json"
run_setup "${EG[@]}" || fail 'regenerating a lost token failed'
[[ "$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM)" =~ ^[0-9a-f]{64}$ && "$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM)" != "$etok" ]] || fail 'the lost token was not regenerated'
[[ "$(secret_val sbx-egress SH_CREDENTIAL_KEK)" == "$kek" ]] || fail 'regenerating a token rotated the KEK'
render
[[ "$(pod_hash moca-control-plane)" != "$h_on" ]] || fail 'a new host token did not move the settings hash'
pass 'a new host token moves the settings hash, so the control plane rolls'

# The control plane's keksFromBase64 accepts a comma-separated ring, newest first: setup keeps it as is,
# and refuses a bad entry without telling the operator to delete a ring.
k1="$(openssl rand -base64 32 | tr -d '\n')"
k2="$(openssl rand -base64 32 | tr -d '\n')"
ring="$k1,$k2"
set_kek() { jq --arg v "$(printf '%s' "$1" | base64 | tr -d '\n')" '.data.SH_CREDENTIAL_KEK = $v' "$MOCK_STATE/secret-sbx-egress.json" >"$TMP/eg.json" && mv "$TMP/eg.json" "$MOCK_STATE/secret-sbx-egress.json"; }
set_kek "$ring"
run_setup "${EG[@]}" || fail 'a two-entry KEK ring was refused'
[[ "$(secret_val sbx-egress SH_CREDENTIAL_KEK)" == "$ring" ]] || fail 'a re-run rewrote the KEK ring'
set_kek "$k1,c2hvcnQ="
! run_setup "${EG[@]}" || fail 'a ring with a short entry was accepted'
grep -q 'SH_CREDENTIAL_KEK' "$TMP/out" || fail 'the refusal does not name SH_CREDENTIAL_KEK'
! grep -qi 'delete' "$TMP/out" || fail 'a ring refusal advises deleting the key'
[[ "$(secret_val sbx-egress SH_CREDENTIAL_KEK)" == "$k1,c2hvcnQ=" ]] || fail 'a refused ring was rewritten'
set_kek "$kek"
pass 'a KEK ring is kept across a re-run; a bad ring entry is refused with no deletion advice'

# 14c. Several hosts, a hyphenated id pinned to the TypeScript mapping (egressTokenEnvName), the TTL,
# the API CA; dropping a host revokes its token and deletes its bundle; the KEK and the others stay.
reset_state
MULTI='kvm-a=sbx_default;kvm-b=sbx_py312'
run_setup "${EG[@]}" SBX_EGRESS_HOSTS="$MULTI" SBX_EGRESS_CREDENTIAL_TTL_SECONDS=120 SBX_API_CA_FILE="$TMP/ca.crt" || fail 'the multi-host run failed'
has_key sbx-egress SH_EGRESS_TOKEN_KVM_A && has_key sbx-egress SH_EGRESS_TOKEN_KVM_B || fail 'kvm-a/kvm-b do not map to SH_EGRESS_TOKEN_KVM_A/_B'
[[ "$(cm sbx-settings SH_EGRESS_HOSTS)" == '[{"id":"kvm-a","workers":["sbx_default"]},{"id":"kvm-b","workers":["sbx_py312"]}]' ]] || fail "SH_EGRESS_HOSTS: $(cm sbx-settings SH_EGRESS_HOSTS)"
[[ "$(cm sbx-settings SH_EGRESS_CREDENTIAL_TTL_SECONDS)" == 120 ]] || fail 'the TTL did not reach sbx-settings'
ta="$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM_A)" tb="$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM_B)"
[[ "$ta" =~ ^[0-9a-f]{64}$ && "$tb" =~ ^[0-9a-f]{64}$ && "$ta" != "$tb" ]] || fail 'host tokens are not distinct 64-hex values'
[[ "$(cat "$GEN/egress/kvm-a/egress.token")" == "$ta" && "$(cat "$GEN/egress/kvm-b/egress.token")" == "$tb" ]] || fail 'a bundle carries the wrong host token'
cmp -s "$TMP/ca.crt" "$GEN/egress/kvm-a/api-ca.crt" && [[ "$(mode "$GEN/egress/kvm-a/api-ca.crt")" == 600 ]] || fail 'SBX_API_CA_FILE is not bundled as a 0600 api-ca.crt'
kek="$(secret_val sbx-egress SH_CREDENTIAL_KEK)"
: >"$MOCK_LOG"
run_setup "${EG[@]}" SBX_EGRESS_HOSTS='kvm-a=sbx_default,sbx_py312' || fail 'dropping a host failed'
! has_key sbx-egress SH_EGRESS_TOKEN_KVM_B || fail 'the dropped host'"'"'s token is still in sbx-egress'
[[ ! -e "$GEN/egress/kvm-b" ]] || fail 'the dropped host'"'"'s bundle is still on disk'
[[ "$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM_A)" == "$ta" && "$(secret_val sbx-egress SH_CREDENTIAL_KEK)" == "$kek" ]] || fail 'dropping a host rotated the KEK or another token'
grep -q 'kubectl patch secret sbx-egress' "$MOCK_LOG" || fail 'the dropped token was not revoked by an explicit null patch'
! grep -qF "$tb" "$MOCK_LOG" "$TMP/out" || fail 'a token reached argv or the log'
pass 'several hosts: kvm-a -> SH_EGRESS_TOKEN_KVM_A, TTL and API CA reach their files, a dropped host loses its token and bundle'

# Off again: the Secret stays, the overlay loses the component.
run_setup true || fail 'turning egress off failed'
[[ "$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM_A)" == "$ta" && "$(secret_val sbx-egress SH_CREDENTIAL_KEK)" == "$kek" ]] || fail 'turning egress off touched sbx-egress'
! grep -q 'egress' "$K" || fail 'the overlay still names egress after turning it off'
! jq -e '.data | has("SH_EGRESS_HOSTS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null || fail 'SH_EGRESS_HOSTS stays in sbx-settings after turning egress off'
pass 'turning egress off leaves sbx-egress in place and drops the component and the settings'

# 14d. Refusals, each before anything is applied.
egress_refusals=(
  'export SBX_EGRESS_CREDENTIALS=2 => SBX_EGRESS_CREDENTIALS must be unset, 0 or 1'
  'export SBX_EGRESS_CREDENTIALS=yes => SBX_EGRESS_CREDENTIALS must be unset, 0 or 1'
  'export SBX_EGRESS_HOSTS="a=sbx_default,sbx_default;b=sbx_py312" => worker .sbx_default. is listed twice'
  'export SBX_EGRESS_HOSTS="a=sbx_default;b=sbx_default,sbx_py312" => worker .sbx_default. is listed twice'
  'export SBX_EGRESS_HOSTS="a=sbx_default" => worker .sbx_py312. is not owned by any host'
  'export SBX_EGRESS_HOSTS="a=sbx_default,sbx_py312,sbx_other" => worker .sbx_other. is not in SBX_WORKERS'
  'export SBX_EGRESS_HOSTS="Kvm=sbx_default,sbx_py312" => host id .Kvm. must match'
  'export SBX_EGRESS_HOSTS="-a=sbx_default,sbx_py312" => host id .-a. must match'
  'export SBX_EGRESS_HOSTS="a=sbx_default;a=sbx_py312" => host id .a. is listed twice'
  'export SBX_EGRESS_HOSTS="a=sbx_default;;b=sbx_py312" => SBX_EGRESS_HOSTS has an empty entry'
  'export SBX_EGRESS_HOSTS="a=" => SBX_EGRESS_HOSTS entry .a=. lists no worker'
  'export SBX_EGRESS_HOSTS="a" => SBX_EGRESS_HOSTS entry .a. is not id=worker,worker'
  'export SBX_EGRESS_HOSTS="a=sbx_default, sbx_py312" => SBX_EGRESS_HOSTS must not contain whitespace'
  'export SBX_EGRESS_CREDENTIAL_TTL_SECONDS=4 => SBX_EGRESS_CREDENTIAL_TTL_SECONDS must be a whole number of seconds, 5-300'
  'export SBX_CREDENTIAL_STORE=vualt => SBX_CREDENTIAL_STORE must be file or vault'
  'export SBX_CREDENTIAL_STORE=kubernetes => SBX_CREDENTIAL_STORE must be file or vault'
  'export SBX_CREDENTIAL_STORE=vault => SBX_CREDENTIAL_STORE=vault needs SBX_VAULT_ADDR'
  'export SBX_CREDENTIAL_STORE=vault SBX_VAULT_ADDR=vault.internal:8200 => SBX_VAULT_ADDR must be an absolute http'
  'export SBX_CREDENTIAL_STORE=vault SBX_VAULT_ADDR=/secret => SBX_VAULT_ADDR must be an absolute http'
  'export SBX_VAULT_ADDR=https://vault.internal:8200 => SBX_VAULT_ADDR needs SBX_CREDENTIAL_STORE=vault'
  'export SBX_VAULT_KV_MOUNT=kv => SBX_VAULT_KV_MOUNT needs SBX_CREDENTIAL_STORE=vault'
  'export SBX_EGRESS_CREDENTIAL_TTL_SECONDS=301 => SBX_EGRESS_CREDENTIAL_TTL_SECONDS must be'
  'export SBX_EGRESS_CREDENTIAL_TTL_SECONDS=1m => SBX_EGRESS_CREDENTIAL_TTL_SECONDS must be'
)
refuse_each reset_state 'export SBX_EGRESS_CREDENTIALS=1; ' "${egress_refusals[@]}"
# A worker in SBX_WORKERS with no template is not an egress worker (the control plane refuses it at boot):
# the default kvm host leaves it out, and naming it in SBX_EGRESS_HOSTS is refused before anything is applied.
reset_state
run_setup eval "export SBX_EGRESS_CREDENTIALS=1 SBX_WORKERS='sbx_default sbx_py312 sbx_nt'" || fail "non-template worker broke the default host: $(cat "$TMP/out")"
cm sbx-settings SH_EGRESS_HOSTS | jq -e '. == [{"id":"kvm","workers":["sbx_default","sbx_py312"]}]' >/dev/null || fail 'the default egress host owns a non-template worker'
reset_state
! run_setup eval "export SBX_EGRESS_CREDENTIALS=1 SBX_WORKERS='sbx_default sbx_py312 sbx_nt' SBX_EGRESS_HOSTS='a=sbx_default,sbx_py312,sbx_nt'" || fail 'accepted a non-template worker in SBX_EGRESS_HOSTS'
grep -q "worker 'sbx_nt' serves no template" "$TMP/out" || fail "non-template egress worker not named: $(cat "$TMP/out")"
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'changed something before refusing a non-template egress worker'
pass 'egress hosts take only template workers: the default host skips others, an explicit one is refused'
pass 'refuses a bad switch, a worker listed twice or owned by no host, bad ids, bad separators and an out-of-range TTL'

# 14b. The Vault credential store (moca#823): SBX_CREDENTIAL_STORE=vault lists the vault Component
# instead of the file one, and carries the connection settings into sbx-settings. The TOKEN is never a
# setting -- a Vault Agent writes it to a file -- so no Secret and no ConfigMap key may hold one.
reset_state
run_setup eval "export SBX_EGRESS_CREDENTIALS=1 SBX_CREDENTIAL_STORE=vault SBX_VAULT_ADDR=https://vault.internal:8200" ||
  fail "egress on with vault failed: $(cat "$TMP/out")"
grep -q 'components:' "$K" || fail 'the vault run lists no components'
grep -q -- '- ../../k8s/overlays/ocp-sbx/egress-credentials-vault$' "$K" ||
  fail "the vault run does not list the egress-credentials-vault Component: $(cat "$K")"
! grep -q -- '- ../../k8s/overlays/ocp-sbx/egress-credentials$' "$K" ||
  fail 'the vault run lists the file-store Component as well (both set SH_CREDENTIAL_STORE)'
[[ "$(cm sbx-settings VAULT_ADDR)" == https://vault.internal:8200 ]] || fail 'VAULT_ADDR is not in sbx-settings'
# Unset optionals stay out, so the store keeps its code defaults rather than being pinned to them here.
for k in SH_VAULT_KV_MOUNT SH_VAULT_PATH VAULT_NAMESPACE; do
  [[ -z "$(cm sbx-settings "$k")" ]] || fail "$k is in sbx-settings although it was not set"
done
# The KEK is still generated and kept in sbx-egress: Vault holds ciphertext only.
[[ -n "$(secret_val sbx-egress SH_CREDENTIAL_KEK)" ]] || fail 'the vault run did not keep the KEK in sbx-egress'
[[ "$(secret_val sbx-egress SH_CREDENTIAL_KEK | base64 --decode | wc -c | tr -d ' ')" == 32 ]] ||
  fail 'the vault run KEK is not 32 bytes'
! jq -e '.data | has("VAULT_TOKEN")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null ||
  fail 'a static VAULT_TOKEN reached sbx-settings'
render
# The VALUE, not just the key: greping for the name alone passes if the FILE component had been
# listed, or if the key came from the base (which sets kubernetes and the sbx overlay deletes).
cp_render_env() { awk -v n="$1" '$0 ~ "- name: " n "$" { f = 1; next } f && $1 == "value:" { print $2; exit } f { exit }' "$TMP/render.yaml"; }
[[ "$(cp_render_env SH_CREDENTIAL_STORE)" == vault ]] ||
  fail "the rendered vault stack's SH_CREDENTIAL_STORE is not vault: '$(cp_render_env SH_CREDENTIAL_STORE)'"
# The boot-critical pair, end to end: setup.sh writes SH_EGRESS_HOSTS into sbx-settings AND the
# component must reference it, or the control plane refuses to boot with the KEK mounted.
grep -q 'name: SH_EGRESS_HOSTS' "$TMP/render.yaml" ||
  fail 'the rendered vault stack never reads SH_EGRESS_HOSTS: the control plane would refuse to boot'
! grep -q 'claimName: moca-sbx-credentials' "$TMP/render.yaml" || fail 'the rendered vault stack still mounts the file-store PVC'
pass 'egress on with vault: the vault Component only, VAULT_ADDR in sbx-settings, unset optionals omitted, the KEK still in sbx-egress, no token anywhere'

# SBX_STORAGE_CLASS with the vault store: the vault component renders no credential PVC, so no patch
# may target one. kustomize tolerates an unmatched target SILENTLY, so a stray patch would not fail
# the render -- it would just never apply the class anywhere, which is why this is asserted here.
reset_state
run_setup eval "export SBX_EGRESS_CREDENTIALS=1 SBX_CREDENTIAL_STORE=vault SBX_VAULT_ADDR=https://v.invalid SBX_STORAGE_CLASS=gp3" ||
  fail "egress on with vault and a storage class failed: $(cat "$TMP/out")"
! grep -q 'name: moca-sbx-credentials' "$K" ||
  fail 'the vault run patches a storage class onto moca-sbx-credentials, a PVC it does not render'
grep -q 'name: moca-sbx-templates\|volumeClaimTemplates' "$K" ||
  fail 'the vault run stopped patching the storage class onto the claims it does render'
render
pass 'SBX_STORAGE_CLASS with vault: no patch targets the credential PVC the vault store does not render'

# The optionals do reach sbx-settings when set, under the names the control plane reads.
reset_state
run_setup eval "export SBX_EGRESS_CREDENTIALS=1 SBX_CREDENTIAL_STORE=vault SBX_VAULT_ADDR=https://v.invalid SBX_VAULT_KV_MOUNT=kv SBX_VAULT_PATH=sbx/creds SBX_VAULT_NAMESPACE=research" ||
  fail "egress on with the vault optionals failed: $(cat "$TMP/out")"
[[ "$(cm sbx-settings SH_VAULT_KV_MOUNT)" == kv ]] || fail 'SH_VAULT_KV_MOUNT is not in sbx-settings'
[[ "$(cm sbx-settings SH_VAULT_PATH)" == sbx/creds ]] || fail 'SH_VAULT_PATH is not in sbx-settings'
[[ "$(cm sbx-settings VAULT_NAMESPACE)" == research ]] || fail 'VAULT_NAMESPACE is not in sbx-settings'
pass 'the vault mount, path and namespace reach sbx-settings as SH_VAULT_KV_MOUNT, SH_VAULT_PATH and VAULT_NAMESPACE'

# file is the default and the unchanged shape: the file Component, and no Vault key in sbx-settings.
reset_state
run_setup eval "export SBX_EGRESS_CREDENTIALS=1" || fail "egress on with the default store failed: $(cat "$TMP/out")"
grep -q -- '- ../../k8s/overlays/ocp-sbx/egress-credentials$' "$K" || fail 'the default store is not the file Component'
! grep -q 'egress-credentials-vault' "$K" || fail 'the default store listed the vault Component'
! jq -e '.data | keys | any(startswith("VAULT_") or startswith("SH_VAULT_"))' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null ||
  fail 'the file store put a Vault key in sbx-settings'
pass 'SBX_CREDENTIAL_STORE defaults to file: the file Component, no Vault settings'

# The store settings are refused when the feature is off, rather than silently doing nothing.
for bad in 'SBX_CREDENTIAL_STORE=vault' 'SBX_VAULT_ADDR=https://v.invalid' 'SBX_VAULT_NAMESPACE=research'; do
  reset_state
  ! run_setup eval "export $bad" || fail "accepted $bad with egress off"
  grep -Eq -- "${bad%%=*} needs SBX_EGRESS_CREDENTIALS=1" "$TMP/out" || fail "refused $bad, but not by naming the switch: $(cat "$TMP/out")"
  ! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail "changed something before refusing $bad"
done
pass 'the credential-store settings are refused with egress off, naming the switch they need'

# 15. The template store (template lifecycle spec §3.1, §6.1, §7.2) behind SBX_TEMPLATE_STORE=1.
reset_state
run_setup true || fail 'store off failed'
cp "$K" "$TMP/store-off.yaml"
run_setup export SBX_TEMPLATE_STORE=0 || fail 'SBX_TEMPLATE_STORE=0 failed'
cmp -s "$TMP/store-off.yaml" "$K" || fail 'SBX_TEMPLATE_STORE=0 differs from unset'
! grep -q 'template-store\|sbx-template-hosts' "$K" "$MOCK_LOG" || fail 'store off touched the store'
render
! grep -q 'moca-sbx-templates\|SH_PROVENANCE_DIR' "$TMP/render.yaml" || fail 'store off renders the store'
pass 'store off (unset or 0) changes nothing'

run_setup export SBX_TEMPLATE_STORE=1 || fail "store on without hosts failed: $(cat "$TMP/out")"
[[ "$(cm sbx-settings SH_TEMPLATE_HOSTS)" == '[]' ]] || fail "SH_TEMPLATE_HOSTS without hosts: $(cm sbx-settings SH_TEMPLATE_HOSTS)"
[[ -f "$MOCK_STATE/secret-sbx-template-hosts.json" ]] || fail 'store on without hosts applied no sbx-template-hosts (the credentials volume names it)'
[[ ! -e "$GEN/host-agent" ]] || fail 'store on without hosts wrote a host-agent bundle'
pass 'store on without hosts: no host, an empty sbx-template-hosts for the credentials volume, no bundle'

ST=(export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a host-1')
run_setup "${ST[@]}" || fail "store on failed: $(cat "$TMP/out")"
grep -q -- '- ../../k8s/overlays/ocp-sbx/template-store' "$K" || fail 'the overlay does not include the template-store component'
[[ "$(cm sbx-settings SH_TEMPLATE_HOSTS)" == '[{"id":"kvm-a"},{"id":"host-1"}]' ]] || fail "SH_TEMPLATE_HOSTS: $(cm sbx-settings SH_TEMPLATE_HOSTS)"
ta="$(secret_val sbx-template-hosts SH_HOST_TOKEN_KVM_A)" tb="$(secret_val sbx-template-hosts SH_HOST_TOKEN_HOST_1)"
[[ "$ta" =~ ^[0-9a-f]{64}$ && "$tb" =~ ^[0-9a-f]{64}$ && "$ta" != "$tb" ]] || fail 'host tokens are not distinct 64-hex values'
jq -e '.metadata.labels["sbx.moca.dev/setup"] == "true"' "$MOCK_STATE/secret-sbx-template-hosts.json" >/dev/null || fail 'sbx-template-hosts is not labelled'
HB="$GEN/host-agent/kvm-a"
[[ "$(cat "$HB/host-agent.env")" == $'SBX_API_URL=https://sbx-api.apps.example.invalid\nSBX_HOST_ID=kvm-a\nSBX_ACTIVE_LIMIT=8\nSBX_AGENT_INSTALL=0\nBUILD_VM_MEMORY_BOUND=required' ]] || fail "host-agent.env: $(cat "$HB/host-agent.env")"
[[ ! -e "$HB/worker-defaults.env" && ! -e "$HB/relay-ca.crt" ]] || fail 'auto-install off wrote the worker defaults into the host bundle'
[[ "$(cat "$HB/host-agent.token")" == "$ta" && "$(mode "$HB")" == 700 && "$(mode "$HB/host-agent.token")" == 600 ]] || fail 'the host-agent bundle'
for v in "$ta" "$tb"; do ! grep -qF "$v" "$MOCK_LOG" "$TMP/out" "$HB/host-agent.env" || fail 'a host token reached argv, the log or the env file'; done
render
grep -q 'claimName: moca-sbx-templates' "$TMP/render.yaml" && grep -q 'value: /var/lib/moca/templates' "$TMP/render.yaml" || fail 'the store volume does not render'
grep -q 'name: sbx-template-hosts' "$TMP/render.yaml" || fail 'the host tokens are not mounted'
h1="$(pod_hash moca-control-plane)"
# SBX_HOST_ACTIVE_LIMIT sets each bundle's SBX_ACTIVE_LIMIT (default 8: 0 would run no worker), and
# is checked first.
run_setup "${ST[@]}" SBX_HOST_ACTIVE_LIMIT=3 || fail "SBX_HOST_ACTIVE_LIMIT=3 failed: $(cat "$TMP/out")"
grep -qx SBX_ACTIVE_LIMIT=3 "$GEN/host-agent/kvm-a/host-agent.env" && grep -qx SBX_ACTIVE_LIMIT=3 "$GEN/host-agent/host-1/host-agent.env" ||
  fail "SBX_HOST_ACTIVE_LIMIT=3 is not each bundle's SBX_ACTIVE_LIMIT: $(cat "$GEN/host-agent/kvm-a/host-agent.env")"
[[ "$(pod_hash moca-control-plane)" == "$h1" ]] || fail 'SBX_HOST_ACTIVE_LIMIT rolled the control plane (it is a host setting alone)'
for bad in 0 03 10000 x; do
  ! run_setup "${ST[@]}" SBX_HOST_ACTIVE_LIMIT="$bad" || fail "SBX_HOST_ACTIVE_LIMIT=$bad was accepted"
  grep -q 'SBX_HOST_ACTIVE_LIMIT must be a whole number of workers, 1-9999' "$TMP/out" || fail "SBX_HOST_ACTIVE_LIMIT=$bad: $(cat "$TMP/out")"
done
! run_setup export SBX_HOST_ACTIVE_LIMIT=4 || fail 'SBX_HOST_ACTIVE_LIMIT without the store was accepted'
grep -q 'SBX_HOST_ACTIVE_LIMIT needs SBX_TEMPLATE_STORE=1' "$TMP/out" || fail "SBX_HOST_ACTIVE_LIMIT without the store: $(cat "$TMP/out")"
pass 'SBX_HOST_ACTIVE_LIMIT is each host bundle'"'"'s SBX_ACTIVE_LIMIT (default 8), 1-9999, only with the store'
# SBX_BUILD_VM_MEMORY_BOUND (#1320) sets each bundle's BUILD_VM_MEMORY_BOUND (default required, above),
# and any other value is refused before anything is applied or written.
run_setup "${ST[@]}" SBX_BUILD_VM_MEMORY_BOUND=auto || fail "SBX_BUILD_VM_MEMORY_BOUND=auto failed: $(cat "$TMP/out")"
for id in kvm-a host-1; do
  [[ "$(tail -1 "$GEN/host-agent/$id/host-agent.env")" == BUILD_VM_MEMORY_BOUND=auto && "$(grep -c '^BUILD_VM_MEMORY_BOUND=' "$GEN/host-agent/$id/host-agent.env")" == 1 ]] ||
    fail "SBX_BUILD_VM_MEMORY_BOUND=auto is not the bundle's BUILD_VM_MEMORY_BOUND of $id: $(cat "$GEN/host-agent/$id/host-agent.env")"
done
[[ "$(pod_hash moca-control-plane)" == "$h1" ]] || fail 'SBX_BUILD_VM_MEMORY_BOUND rolled the control plane (it is a host setting alone)'
cp "$GEN/host-agent/kvm-a/host-agent.env" "$TMP/bound-auto.env"
refuse_each ': >"$MOCK_LOG"' "export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a host-1' " \
  'SBX_BUILD_VM_MEMORY_BOUND=yes => SBX_BUILD_VM_MEMORY_BOUND must be unset, required, auto or off' \
  'SBX_BUILD_VM_MEMORY_BOUND=Required => SBX_BUILD_VM_MEMORY_BOUND must be unset, required, auto or off'
cmp -s "$TMP/bound-auto.env" "$GEN/host-agent/kvm-a/host-agent.env" || fail "a refused SBX_BUILD_VM_MEMORY_BOUND rewrote the bundle: $(cat "$GEN/host-agent/kvm-a/host-agent.env")"
! run_setup export SBX_BUILD_VM_MEMORY_BOUND=off || fail 'SBX_BUILD_VM_MEMORY_BOUND without the store was accepted'
grep -q 'SBX_BUILD_VM_MEMORY_BOUND needs SBX_TEMPLATE_STORE=1' "$TMP/out" || fail "SBX_BUILD_VM_MEMORY_BOUND without the store: $(cat "$TMP/out")"
pass 'SBX_BUILD_VM_MEMORY_BOUND is each host bundle'"'"'s BUILD_VM_MEMORY_BOUND (default required); another value is refused before anything is written, and it needs the store'
run_setup "${ST[@]}" || fail 'store re-run'
[[ "$(secret_val sbx-template-hosts SH_HOST_TOKEN_KVM_A)" == "$ta" ]] || fail 'a re-run rotated a host token'
render
[[ "$(pod_hash moca-control-plane)" == "$h1" ]] || fail 'a re-run moved the settings hash'
pass 'store on: the component, SH_TEMPLATE_HOSTS, a kept token per host (hyphen to underscore), 0700/0600 bundles, nothing secret in argv or the log, a re-run unchanged'

run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a' || fail 'dropping a host failed'
! has_key sbx-template-hosts SH_HOST_TOKEN_HOST_1 || fail "the dropped host's token is still there"
[[ ! -e "$GEN/host-agent/host-1" ]] || fail "the dropped host's bundle is still there"
grep -q 'kubectl patch secret sbx-template-hosts' "$MOCK_LOG" || fail 'the dropped token was not revoked by a null patch'
render
[[ "$(pod_hash moca-control-plane)" != "$h1" ]] || fail 'revoking a host token did not roll the control plane'
pass 'a dropped host loses its token and bundle, and the control plane rolls'

# With egress too: both components, each with its own volume, and the credentials volume keeps
# every source.
run_setup export SBX_TEMPLATE_STORE=1 SBX_EGRESS_CREDENTIALS=1 || fail 'store with egress failed'
grep -q -- '- ../../k8s/overlays/ocp-sbx/egress-credentials' "$K" && grep -q -- '- ../../k8s/overlays/ocp-sbx/template-store' "$K" ||
  fail 'with egress and the store, the overlay does not list both components'
render
grep -q 'claimName: moca-sbx-templates' "$TMP/render.yaml" && grep -q 'claimName: moca-sbx-credentials' "$TMP/render.yaml" &&
  grep -q 'name: sbx-egress' "$TMP/render.yaml" && grep -q 'name: sbx-template-hosts' "$TMP/render.yaml" && grep -q 'name: moca-mu1' "$TMP/render.yaml" ||
  fail 'with egress and the store, a volume or a credentials source is missing'
pass 'with egress on as well, both volumes mount and the credentials volume mounts moca-mu1, sbx-egress and sbx-template-hosts'

# Turning it off drops the component and leaves the PVC: setup.sh deletes nothing of the store.
run_setup true || fail 'store off again failed'
! grep -q 'template-store' "$K" || fail 'the overlay still names the store after turning it off'
! grep -qE 'delete.*(pvc|persistentvolumeclaim).*moca-sbx-templates' "$MOCK_LOG" || fail 'turning the store off deleted its PVC'
pass 'turning the store off drops the component and leaves its PVC'

refuse_each reset_state '' 'export SBX_TEMPLATE_STORE=2 => SBX_TEMPLATE_STORE must be unset, 0 or 1' \
  'export SBX_TEMPLATE_STORE=yes => SBX_TEMPLATE_STORE must be unset, 0 or 1' \
  'export SBX_TEMPLATE_HOSTS=a => SBX_TEMPLATE_HOSTS needs SBX_TEMPLATE_STORE=1' \
  "export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='A' => template host id .A. must match" \
  "export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='a a' => listed twice"
pass 'refuses a bad store switch, hosts without the store, a bad or repeated host id, before anything is applied'

# SBX_TEMPLATE_AUTO_INSTALL (template auto-install design §4.4, §8.1): 1 turns worker tokens on in
# the control plane and the relay, and puts SBX_AGENT_INSTALL=1 and the worker defaults into each
# template host's bundle. It needs the store and a template host; 0 (or unset) writes the off forms.
refuse_each reset_state '' 'export SBX_TEMPLATE_AUTO_INSTALL=1 => SBX_TEMPLATE_AUTO_INSTALL=1 needs SBX_TEMPLATE_STORE=1 and SBX_TEMPLATE_HOSTS' \
  'export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_AUTO_INSTALL=1 => SBX_TEMPLATE_AUTO_INSTALL=1 needs SBX_TEMPLATE_STORE=1 and SBX_TEMPLATE_HOSTS' \
  'export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_AUTO_INSTALL=yes => SBX_TEMPLATE_AUTO_INSTALL must be unset, 0 or 1' \
  "export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS=kvm-a SBX_TEMPLATE_AUTO_INSTALL=1 SBX_WORKER_TOKEN_TTL_S=100 => SBX_WORKER_TOKEN_TTL_S must be a whole number of seconds, 3600-2592000" \
  "export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS=kvm-a SBX_TEMPLATE_AUTO_INSTALL=1 SBX_WORKER_TOKEN_TTL_S=2592001 => SBX_WORKER_TOKEN_TTL_S must be a whole number of seconds, 3600-2592000" \
  "export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS=kvm-a SBX_TEMPLATE_AUTO_INSTALL=1 SBX_WORKER_TOKEN_TTL_S=03600 => SBX_WORKER_TOKEN_TTL_S must be a whole number of seconds, 3600-2592000" \
  "export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS=kvm-a SBX_WORKER_TOKEN_TTL_S=3600 => SBX_WORKER_TOKEN_TTL_S needs SBX_TEMPLATE_AUTO_INSTALL=1"
reset_state
run_setup true || fail 'the auto-install baseline run failed'
cp "$K" "$TMP/auto-install-unset.yaml"
! jq -e '.data | has("SH_WORKER_TOKENS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null || fail 'auto-install unset wrote SH_WORKER_TOKENS'
run_setup export SBX_TEMPLATE_AUTO_INSTALL=0 || fail "SBX_TEMPLATE_AUTO_INSTALL=0 failed: $(cat "$TMP/out")"
cmp -s "$TMP/auto-install-unset.yaml" "$K" || fail 'SBX_TEMPLATE_AUTO_INSTALL=0 differs from unset'
run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a host-1' SBX_TEMPLATE_AUTO_INSTALL=0 || fail "store on with SBX_TEMPLATE_AUTO_INSTALL=0 failed: $(cat "$TMP/out")"
! jq -e '.data | has("SH_WORKER_TOKENS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null || fail 'auto-install off wrote SH_WORKER_TOKENS'
render
ai_cp0="$(pod_hash moca-control-plane)" ai_relay0="$(pod_hash sandbox-relay)"
pass 'refuses SBX_TEMPLATE_AUTO_INSTALL=1 without the store or a template host, a bad value, a bad or unused SBX_WORKER_TOKEN_TTL_S, before anything is applied; 0 is unset, no SH_WORKER_TOKENS'

AI=(export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a host-1' SBX_TEMPLATE_AUTO_INSTALL=1)
run_setup "${AI[@]}" || fail "auto-install on failed: $(cat "$TMP/out")"
[[ "$(cm sbx-settings SH_WORKER_TOKENS)" == 1 ]] || fail "auto-install on: SH_WORKER_TOKENS is '$(cm sbx-settings SH_WORKER_TOKENS)'"
! jq -e '.data | has("SH_WORKER_TOKEN_TTL_SECONDS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null ||
  fail 'SH_WORKER_TOKEN_TTL_SECONDS is written with SBX_WORKER_TOKEN_TTL_S unset (the control plane defaults it)'
render
[[ "$(pod_hash moca-control-plane)" != "$ai_cp0" && "$(pod_hash sandbox-relay)" != "$ai_relay0" ]] ||
  fail 'turning auto-install on did not roll both the control plane and the relay'
ai_cp1="$(pod_hash moca-control-plane)" ai_relay1="$(pod_hash sandbox-relay)"
for id in kvm-a host-1; do
  HB="$GEN/host-agent/$id" WD="$GEN/host-agent/$id/worker-defaults.env"
  [[ "$(cat "$HB/host-agent.env")" == "SBX_API_URL=https://sbx-api.apps.example.invalid"$'\n'"SBX_HOST_ID=$id"$'\n'"SBX_ACTIVE_LIMIT=8"$'\n'"SBX_AGENT_INSTALL=1"$'\n'"BUILD_VM_MEMORY_BOUND=required" ]] ||
    fail "auto-install on, host-agent.env of $id: $(cat "$HB/host-agent.env")"
  [[ -f "$WD" && "$(mode "$WD")" == 600 ]] || fail "no 0600 worker-defaults.env in the bundle of host $id"
  [[ "$(cut -d= -f1 "$WD" | tr '\n' ' ')" == 'RELAY_ADDR RELAY_TLS SH_WORKSPACE_IDLE SH_WORKSPACE_IMAGE_MB SH_LEASE_IDLE_CEILING_S SH_LEASE_CACHE_DROP_S SH_LEASE_CACHE_DROP_CEILING_S SH_LEASE_FPR_ORDER ' ]] ||
    fail "worker-defaults.env of $id does not hold exactly install-host.sh's eight keys: $(cut -d= -f1 "$WD" | tr '\n' ' ')"
  # The same values as the curated worker bundles, less the worker's own id and token.
  [[ "$(cat "$WD")" == "$(grep -vE '^SANDBOX_(ID|TOKEN)=' "$GEN/workers/sbx_default/worker.env")" ]] ||
    fail "worker-defaults.env of $id differs from a worker bundle's settings: $(cat "$WD")"
  ! grep -qE '^SANDBOX_(ID|TOKEN)=' "$WD" || fail "worker-defaults.env of $id holds a sandbox id or token"
  [[ -f "$HB/relay-ca.crt" && "$(mode "$HB/relay-ca.crt")" == 600 ]] && cmp -s "$HB/relay-ca.crt" "$GEN/attach-ca.crt" ||
    fail "the bundle of host $id does not carry the self-signed attach CA as a 0600 relay-ca.crt"
done
grep -q '/etc/sbx/host-agent/' "$TMP/out" || fail 'the bundle log line does not name /etc/sbx/host-agent/'
run_setup "${AI[@]}" SBX_WORKER_TOKEN_TTL_S=3600 || fail "auto-install on with a token lifetime failed: $(cat "$TMP/out")"
[[ "$(cm sbx-settings SH_WORKER_TOKEN_TTL_SECONDS)" == 3600 ]] || fail "SH_WORKER_TOKEN_TTL_SECONDS: '$(cm sbx-settings SH_WORKER_TOKEN_TTL_SECONDS)'"
render
[[ "$(pod_hash moca-control-plane)" != "$ai_cp1" && "$(pod_hash sandbox-relay)" == "$ai_relay1" ]] ||
  fail 'a token lifetime must roll the control plane alone (the relay does not read it)'
pass 'auto-install on: SH_WORKER_TOKENS=1 for both, SBX_AGENT_INSTALL=1, a 0600 worker-defaults.env with exactly the eight keys a worker bundle has, the attach CA, and SBX_WORKER_TOKEN_TTL_S passed through'

run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a host-1' || fail "auto-install back off failed: $(cat "$TMP/out")"
! jq -e '.data | has("SH_WORKER_TOKENS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null || fail 'turning auto-install off kept SH_WORKER_TOKENS'
! jq -e '.data | has("SH_WORKER_TOKEN_TTL_SECONDS")' "$MOCK_STATE/configmap-sbx-settings.json" >/dev/null || fail 'turning auto-install off kept SH_WORKER_TOKEN_TTL_SECONDS'
for id in kvm-a host-1; do
  HB="$GEN/host-agent/$id"
  grep -qx SBX_AGENT_INSTALL=0 "$HB/host-agent.env" && ! grep -q '^SBX_AGENT_INSTALL=1' "$HB/host-agent.env" || fail "auto-install back off, host-agent.env of $id: $(cat "$HB/host-agent.env")"
  [[ ! -e "$HB/worker-defaults.env" && ! -e "$HB/relay-ca.crt" ]] || fail "turning auto-install off left the worker defaults in the bundle of host $id"
done
render
[[ "$(pod_hash moca-control-plane)" == "$ai_cp0" && "$(pod_hash sandbox-relay)" == "$ai_relay0" ]] || fail 'turning auto-install off did not return both hashes to the off form'
grep -q 'WARNING: SBX_TEMPLATE_AUTO_INSTALL is off but the live sbx-settings has SH_WORKER_TOKENS=1: agent-installed workers will be refused by the relay after this run' "$TMP/out" ||
  fail "turning auto-install off did not warn about the agent-installed workers: $(cat "$TMP/out")"
grep -q 'install-host.sh --uninstall <worker> --keep-shared' "$TMP/out" || fail 'the warning does not say how to uninstall'
run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a host-1' || fail "auto-install off again failed: $(cat "$TMP/out")"
grep -q 'SH_WORKER_TOKENS=1' "$TMP/out" && fail 'auto-install off to off warned about worker tokens'
pass 'auto-install back off: no SH_WORKER_TOKENS, SBX_AGENT_INSTALL=0, the stale worker defaults removed, both hashes as before; warns once about agent-installed workers'

# SBX_EGRESS_HOSTS with host= (template auto-install design §4.4, #1130): an empty worker list for a
# template host, so egress works on a host with no curated worker; any other host still needs one.
EH=(export SBX_EGRESS_CREDENTIALS=1 SBX_TEMPLATE_STORE=1 SBX_EGRESS_HOSTS='kvm-a=;kvm-b=sbx_default,sbx_py312')
reset_state
run_setup "${EH[@]}" SBX_TEMPLATE_HOSTS=kvm-a || fail "an empty worker list for a template host failed: $(cat "$TMP/out")"
[[ "$(cm sbx-settings SH_EGRESS_HOSTS)" == '[{"id":"kvm-a","workers":[]},{"id":"kvm-b","workers":["sbx_default","sbx_py312"]}]' ]] ||
  fail "SH_EGRESS_HOSTS with kvm-a=: $(cm sbx-settings SH_EGRESS_HOSTS)"
[[ "$(secret_val sbx-egress SH_EGRESS_TOKEN_KVM_A)" =~ ^[0-9a-f]{64}$ && -f "$GEN/egress/kvm-a/egress.token" ]] ||
  fail 'the template host with no worker got no egress token or bundle'
refuse_each reset_state '' "export SBX_EGRESS_CREDENTIALS=1 SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS=host-1 SBX_EGRESS_HOSTS='kvm-a=;kvm-b=sbx_default,sbx_py312' => SBX_EGRESS_HOSTS entry 'kvm-a=' lists no worker" \
  "export SBX_EGRESS_CREDENTIALS=1 SBX_EGRESS_HOSTS='kvm-a=;kvm-b=sbx_default,sbx_py312' => SBX_EGRESS_HOSTS entry 'kvm-a=' lists no worker" \
  "export SBX_EGRESS_CREDENTIALS=1 SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='kvm-a kvm-b' SBX_EGRESS_HOSTS='kvm-a=;kvm-b=' => worker 'sbx_default' is not owned by any host"
pass 'SBX_EGRESS_HOSTS takes host= for a template host (workers: [], its token and bundle), and refuses it for any other host'

# 16. SBX_PROFILE=combined (combined control plane design §3.6): the ocp-combined overlay, the
#     harness's keys beside SBX0's, the harness exec token kept, and nothing else changed when unset.
reset_state
run_setup true || fail 'the sandbox-profile run failed'
cp "$K" "$TMP/profile-sandbox.yaml"
run_setup export SBX_PROFILE=sandbox || fail 'SBX_PROFILE=sandbox failed'
cmp -s "$TMP/profile-sandbox.yaml" "$K" || fail 'SBX_PROFILE=sandbox differs from unset'
reset_state
# A sandbox namespace's generated folder, which a combined run from the same checkout must leave alone.
run_setup true || fail 'the sandbox run before the combined one failed'
SBXGEN="$TMP/sbx-generated-before"; cp -R "$GEN" "$SBXGEN"
rm -rf "$MOCK_STATE"; mkdir -p "$MOCK_STATE"; : >"$MOCK_LOG" # the mock cluster is not namespaced
GEN0="$GEN"; GEN="$REPO/deploy/sbx/.generated-moca-sbx-combined-test"
RW="ghcr.io/example/moca-remote-worker@sha256:$(printf 'a%.0s' {1..64})"
MI="ghcr.io/example/moca@sha256:$(printf 'b%.0s' {1..64})"
C=(eval "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_NAMESPACE=moca-sbx-combined-test SBX_SANDBOX_IMAGE=$RW SBX_IMAGE=$MI")
run_setup "${C[@]}" || fail "the combined run failed: $(cat "$TMP/out")"
grep -q 'overlays/ocp-combined' "$K" || fail 'the combined run did not render ocp-combined'
[[ -f "$GEN/kustomization.yaml" && -f "$GEN/moca-ca.crt" ]] || fail 'the combined run did not write .generated-<namespace> (overlay, moca-ca.crt)'
diff -r "$SBXGEN" "$GEN0" >/dev/null || fail 'the combined run changed the sandbox namespace'"'"'s .generated'
for k in SH_SESSION_TOKEN_PRIVATE_KEY SH_SESSION_TOKEN_PUBLIC_KEYS SH_CREDENTIAL_KEK SH_EXCHANGE_TOKEN SH_JANITOR_TOKEN; do
  has_key moca-mu1 "$k" || fail "moca-mu1 has no $k"
done
[[ "$(secret_val moca-mu1 SH_SESSION_TOKEN_PUBLIC_KEYS)" == "$(secret_val sbx-token-keys PUBLIC_KEYS)" ]] ||
  fail 'the supervisor and the relay verify with different public keys'
[[ "$(secret_val moca-mu1 SH_CREDENTIAL_KEK | base64 --decode | wc -c | tr -d ' ')" == 32 ]] || fail 'the KEK is not 32 bytes'
[[ "$(secret_val moca-relay MOCA_RELAY_EXEC_TOKEN)" =~ ^[0-9a-f]{64}$ ]] || fail 'moca-relay has no harness exec token'
[[ "$(secret_val moca-relay-attach SH_RELAY_TOKEN)" == "$(secret_val moca-relay SH_RELAY_TOKEN)" ]] || fail 'moca-relay-attach does not mirror SH_RELAY_TOKEN'
! grep -q 'MOCA_RELAY_EXEC_TOKEN":null' "$MOCK_LOG" || fail 'the combined run removed the harness exec token'
[[ -f "$MOCK_STATE/secret-sbx-template-hosts.json" ]] || fail 'the combined run did not turn the template store on'
[[ -f "$MOCK_STATE/secret-moca-supervisor-tls.json" ]] || fail 'no TLS Secret for the supervisor Route'
[[ "$(cm moca-settings SH_PUBLIC_HARNESS_URL)" == https://moca.apps.example.invalid ]] || fail 'no SH_PUBLIC_HARNESS_URL'
[[ "$(cm moca-settings SH_ALLOW_OPERATOR_FALLBACK)" == false ]] || fail 'SH_ALLOW_OPERATOR_FALLBACK is not false'
render
grep -q 'host: moca.apps.example.invalid' "$TMP/render.yaml" || fail 'the supervisor Route has the wrong host'
grep -q 'host: sbx-api.apps.example.invalid' "$TMP/render.yaml" || fail 'the API Route (moca-api) has the wrong host'
grep -q 'sandbox-relay-exec.moca-sbx-combined-test.svc:9444' "$TMP/render.yaml" || fail 'the supervisor does not reach the relay in this namespace'
! grep -q 'moca-sbx-combined\.svc\|moca-single' "$TMP/render.yaml" || fail 'an address still names a placeholder namespace'
grep -q "image: ghcr.io/example/moca-remote-worker@sha256:" "$TMP/render.yaml" || fail 'the container sandbox image is not pinned by digest'
! grep -q 'moca-remote-worker:latest' "$TMP/render.yaml" || fail 'the container sandbox still runs a tag'
# Every image in the namespace is pinned by digest: none left on a tag.
untagged="$(grep -E '^\s+image: ' "$TMP/render.yaml" | grep -v '@sha256:[0-9a-f]\{64\}' || true)"
[[ -z "$untagged" ]] || fail "images not pinned by digest: $untagged"
[[ -n "$(pod_hash moca-supervisor)" && "$(pod_hash moca-supervisor)" == "$(pod_hash moca-control-plane)" ]] ||
  fail 'the supervisor does not roll with the settings'
grep -q 'rollout status deployment/moca-supervisor' "$MOCK_LOG" || fail 'the combined run did not wait for the supervisor'
key="$(secret_val moca-mu1 SH_CREDENTIAL_KEK)"; xt="$(secret_val moca-mu1 SH_EXCHANGE_TOKEN)"
! grep -qF -- "$key" "$MOCK_LOG" "$TMP/out" || fail 'the KEK reached argv or the output'
! grep -qF -- "$xt" "$MOCK_LOG" "$TMP/out" || fail 'the exchange token reached argv or the output'
# Kept on a re-run.
k1="$key" x1="$xt"
run_setup "${C[@]}" || fail 'the combined re-run failed'
[[ "$(secret_val moca-mu1 SH_CREDENTIAL_KEK)" == "$k1" && "$(secret_val moca-mu1 SH_EXCHANGE_TOKEN)" == "$x1" ]] || fail 'a re-run rotated the KEK or the exchange token'
GEN="$GEN0"
pass 'SBX_PROFILE=combined renders ocp-combined with both profiles'"'"' keys, the harness exec token kept, its own addresses and generated folder, and keeps the keys on a re-run'

refusals=(
  'export SBX_PROFILE=harness => SBX_PROFILE must be sandbox or combined'
  'export SBX_PROFILE=combined => SBX_MOCA_HOST is required'
  'export SBX_PROFILE=combined SBX_MOCA_HOST=$SBX_API_HOST => SBX_MOCA_HOST must differ'
  "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_SANDBOX_IMAGE=\$RW SBX_IMAGE=\$MI SBX_EGRESS_CREDENTIALS=1 => not supported with SBX_PROFILE=combined"
  "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_SANDBOX_IMAGE=\$RW SBX_IMAGE=\$MI SBX_TEMPLATE_STORE=0 => needs the template store"
  'export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid => SBX_SANDBOX_IMAGE is required'
  'export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_SANDBOX_IMAGE=x/rw:latest => pinned by digest'
  "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_SANDBOX_IMAGE=\$RW => SBX_IMAGE must be pinned by digest"
  "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_SANDBOX_IMAGE=\$RW SBX_IMAGE=\$MI SBX_SANDBOX_REPLICAS=10 => SBX_SANDBOX_REPLICAS must be 0-9"
)
refuse_each reset_state '' "${refusals[@]}"
pass 'refuses a bad profile, a missing or clashing SBX_MOCA_HOST, egress, no store and a bad replica count with combined'

# 17. SBX_PROFILE=combined refuses an SBX0 namespace (its moca-mu1, or its sbx-api Route) before
#     anything is applied, unless SBX_CONVERT_TO_COMBINED=1.
reset_state
run_setup true || fail 'the sandbox run before the refusal test failed'
before_mu1="$(jq -S . "$MOCK_STATE/secret-moca-mu1.json")"
: >"$MOCK_LOG"
! run_setup "${C[@]}" || fail 'combined accepted an SBX0 namespace (its moca-mu1)'
grep -q 'looks like an SBX0 (sandbox profile) namespace: its moca-mu1 holds SH_JANITOR_TOKEN but no SH_EXCHANGE_TOKEN' "$TMP/out" ||
  fail 'the refusal does not name the moca-mu1 reason'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'changed something before refusing an SBX0 namespace'
[[ "$(jq -S . "$MOCK_STATE/secret-moca-mu1.json")" == "$before_mu1" ]] || fail 'moca-mu1 changed on the refusal'
reset_state
: >"$MOCK_STATE/route-sbx-api.exists"
! run_setup "${C[@]}" || fail 'combined accepted a namespace with the sbx-api Route'
grep -q 'it has the sbx-api Route' "$TMP/out" || fail 'the refusal does not name the Route'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'changed something before refusing the sbx-api Route'
reset_state
! run_setup eval "${C[*]:1}; export MOCK_FAIL_GET=route" || fail 'carried on past a failing read of the Routes'
grep -q 'could not read the Routes' "$TMP/out" || fail 'a failing Route read is not named'
! run_setup eval "${C[*]:1}; export SBX_CONVERT_TO_COMBINED=yes" || fail 'accepted SBX_CONVERT_TO_COMBINED=yes'
grep -q 'SBX_CONVERT_TO_COMBINED must be unset, 0 or 1' "$TMP/out" || fail 'a bad SBX_CONVERT_TO_COMBINED is not named'
# The override converts on purpose.
reset_state
run_setup true || fail 'the sandbox run before the override failed'
: >"$MOCK_STATE/route-sbx-api.exists"
run_setup eval "${C[*]:1}; export SBX_CONVERT_TO_COMBINED=1" || fail "SBX_CONVERT_TO_COMBINED=1 was refused: $(cat "$TMP/out")"
has_key moca-mu1 SH_EXCHANGE_TOKEN || fail 'the override run did not add the exchange token'
pass 'SBX_PROFILE=combined refuses an SBX0 namespace before applying anything, unless SBX_CONVERT_TO_COMBINED=1'

# 18. SBX_REDIS_IMAGE: Redis 7 for data a Redis 7.4 wrote (Valkey 9 cannot read RDB format 12).
reset_state
R7='docker.io/redis:7-alpine@sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499'
run_setup export SBX_REDIS_IMAGE="$R7" || fail "SBX_REDIS_IMAGE run failed: $(cat "$TMP/out")"
render
grep -q 'image: docker.io/redis@sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499' "$TMP/render.yaml" || fail 'redis does not render as the pinned Redis 7'
! grep -q 'valkey/valkey' "$TMP/render.yaml" || fail 'valkey is still rendered with SBX_REDIS_IMAGE set'
reset_state
! run_setup export SBX_REDIS_IMAGE=docker.io/redis:7-alpine || fail 'accepted an unpinned SBX_REDIS_IMAGE'
grep -q 'SBX_REDIS_IMAGE must be pinned by digest' "$TMP/out" || fail 'the refusal does not say why'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'changed something before refusing SBX_REDIS_IMAGE'
pass 'SBX_REDIS_IMAGE renders Redis by digest in place of Valkey; an unpinned one is refused before anything is applied'

# 17. An existing Redis 7 namespace is never switched to Valkey by default (#811): Valkey 9 cannot read
# RDB format 12, and redis-0 would crash-loop. Refused before anything is applied, unless
# SBX_REDIS_IMAGE says which image to keep; a fresh namespace, or one on Valkey, is unaffected.
VK='docker.io/valkey/valkey:9-alpine@sha256:'"$(printf '%064d' 2)"
redis_sts() {
  jq -n --arg i "$1" '{apiVersion: "apps/v1", kind: "StatefulSet", metadata: {name: "redis"},
    spec: {template: {spec: {containers: [{name: "redis", image: $i}]}}}}' >"$MOCK_STATE/statefulset-redis.json"
}
for unset_it in 'unset SBX_REDIS_IMAGE' 'export SBX_REDIS_IMAGE='; do
  reset_state
  redis_sts "$R7"
  ! run_setup eval "$unset_it" || fail "switched a Redis 7 namespace to Valkey ($unset_it)"
  grep -qF "$R7" "$TMP/out" || fail "the Redis 7 refusal does not name the current image ($unset_it)"
  grep -q 'set SBX_REDIS_IMAGE to that image pinned by digest' "$TMP/out" || fail 'the Redis 7 refusal does not say to set SBX_REDIS_IMAGE'
  grep -q 'docs/operate/sandbox-service/runbook.md §2' "$TMP/out" || fail 'the Redis 7 refusal does not point to docs/operate/sandbox-service/runbook.md §2'
  ! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'changed something before refusing to switch Redis 7 to Valkey'
  [[ ! -f "$K" ]] || fail 'applied an overlay before refusing to switch Redis 7 to Valkey'
done
reset_state
redis_sts "$R7"
run_setup export SBX_REDIS_IMAGE="$R7" || fail "SBX_REDIS_IMAGE set to the running Redis 7 was refused: $(cat "$TMP/out")"
grep -qx '    newName: docker.io/redis' "$K" || fail 'SBX_REDIS_IMAGE did not reach the overlay'
reset_state
redis_sts "$VK"
run_setup true || fail "a namespace already on Valkey was refused: $(cat "$TMP/out")"
reset_state
redis_sts 'docker.io/valkey/valkey:9-alpine'
run_setup true || fail "a namespace on an unpinned Valkey was refused: $(cat "$TMP/out")"
reset_state
run_setup true || fail "a fresh namespace (no redis StatefulSet) was refused: $(cat "$TMP/out")"
grep -q 'kubectl get statefulset redis -n moca-sbx-test' "$MOCK_LOG" || fail 'setup.sh never read the redis StatefulSet'
reset_state
redis_sts "$VK"
! run_setup export MOCK_FAIL_GET=redis || fail 'carried on past a failing kubectl get of the redis StatefulSet'
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'changed something after a failing kubectl get of the redis StatefulSet'
pass 'refuses to switch an existing non-Valkey redis StatefulSet to Valkey without SBX_REDIS_IMAGE, naming its image; Valkey, a fresh namespace or SBX_REDIS_IMAGE proceed'

# 19. The relay's control listener (#338), on unless SBX_RELEASE_CONTROL=0 (#879): the release bearer
#     in a Secret of its own (moca-relay-release), both pods' hashes over it, the component last, and
#     with the switch at 0 nothing at all changes -- the relay's hash, its Services and NetworkPolicies
#     and the generated kustomization are the pre-listener ones (14a holds the golden copy; this
#     compares the renders). base_env sets 0; unset is checked against 1 below.
# The rendered objects as one JSON array (kubectl label --local is only a YAML-to-JSON converter).
render_json() { KUBECONFIG=/dev/null "$REAL_KUBECTL" label --local -f "$TMP/render.yaml" sbx-render- -o json | jq -s . >"$TMP/render.json"; }
robj() { jq -c --arg k "$1" --arg n "$2" '.[] | select(.kind == $k and .metadata.name == $n)' "$TMP/render.json"; }
# The relay's own objects: its Deployment, every Service selecting it, every NetworkPolicy on it.
relay_objects() {
  jq -cS '[.[] | select((.kind == "Deployment" and .metadata.name == "sandbox-relay") or
    (.kind == "Service" and .spec.selector.app == "sandbox-relay") or
    (.kind == "NetworkPolicy" and .spec.podSelector.matchLabels.app == "sandbox-relay"))]' "$TMP/render.json"
}
reset_state
run_setup true || fail 'release off (SBX_RELEASE_CONTROL=0) failed'
render; render_json; relay_objects >"$TMP/relay-unset.json"
relay_off="$(pod_hash sandbox-relay)" cp_off="$(pod_hash moca-control-plane)"
[[ ! -e "$MOCK_STATE/secret-moca-relay-release.json" ]] || fail 'release off generated moca-relay-release'
! grep -q 'moca-relay-release\|relay-release-control' "$K" "$MOCK_LOG" || fail 'release off touched the release Secret or component'
! grep -q 'MOCA_RELAY_CONTROL_ADDR\|SH_RELAY_CONTROL_URL\|sandbox-relay-control\|9445' "$TMP/render.yaml" || fail 'release off renders the control listener'
[[ "$(pod_hash sandbox-relay)" == "$relay_off" && "$(pod_hash moca-control-plane)" == "$cp_off" ]] || fail 'release off moved a hash'
pass 'release off (0): no Secret, no component, the relay, its Services and NetworkPolicies and both hashes as before'

mu1_before="$(jq -cS '.data' "$MOCK_STATE/secret-moca-mu1.json")"
run_setup export SBX_RELEASE_CONTROL=1 || fail "release on failed: $(cat "$TMP/out")"
rt="$(secret_val moca-relay-release MOCA_RELAY_RELEASE_TOKEN)"
[[ "$rt" =~ ^[0-9a-f]{64}$ ]] || fail 'the release token is not 64 hex'
jq -e '.metadata.labels["sbx.moca.dev/setup"] == "true"' "$MOCK_STATE/secret-moca-relay-release.json" >/dev/null || fail 'moca-relay-release is not labelled'
jq -e '.data | keys == ["MOCA_RELAY_RELEASE_TOKEN"]' "$MOCK_STATE/secret-moca-relay-release.json" >/dev/null || fail 'moca-relay-release holds more than its token'
for s in moca-relay moca-relay-sandbox-tokens moca-mu1; do
  ! jq -r '.data[] | @base64d' "$MOCK_STATE/secret-$s.json" | grep -qxF -- "$rt" || fail "the release token equals a bearer in $s"
done
! grep -qF -- "$rt" "$MOCK_LOG" "$TMP/out" || fail 'the release token reached argv or the output'
[[ "$(jq -cS '.data' "$MOCK_STATE/secret-moca-mu1.json")" == "$mu1_before" ]] || fail 'turning release on changed moca-mu1'
[[ "$(grep -A1 '^components:' "$K" | tail -1)" == '  - ../../k8s/base/relay-release-control' ]] || fail "the component is not listed: $(cat "$K")"
render; render_json
relay_on="$(pod_hash sandbox-relay)" cp_on="$(pod_hash moca-control-plane)"
[[ "$relay_on" != "$relay_off" && "$cp_on" != "$cp_off" ]] || fail 'turning release on did not roll both pods'
R="$(robj Deployment sandbox-relay)" CPD="$(robj Deployment moca-control-plane)"
[[ "$(jq -r '.spec.template.spec.containers[] | select(.name == "sandbox-relay") | .env[] | select(.name == "MOCA_RELAY_CONTROL_ADDR") | .value' <<<"$R")" == 0.0.0.0:9445 ]] || fail 'the relay has no MOCA_RELAY_CONTROL_ADDR'
[[ "$(jq -r '.spec.template.spec.volumes[] | select(.name == "release-token") | .secret | "\(.secretName)/\(.items[0].key)/\(.defaultMode)"' <<<"$R")" == moca-relay-release/MOCA_RELAY_RELEASE_TOKEN/256 ]] || fail 'the relay does not mount the release token 0400'
! jq -e '[.spec.template.spec.containers[].env[]? | select(.name == "MOCA_RELAY_RELEASE_TOKEN")] | length > 0' <<<"$R" >/dev/null || fail 'the release token is an env value on the relay'
[[ "$(jq -r '.spec.template.spec.containers[] | select(.name == "control-plane") | .env[] | select(.name == "SH_RELAY_CONTROL_URL") | .value' <<<"$CPD")" == http://sandbox-relay-control:9445 ]] || fail 'the control plane has no SH_RELAY_CONTROL_URL'
[[ "$(robj Service sandbox-relay-control | jq -c '[.metadata.namespace, .spec.selector.app, .spec.ports[0].port]')" == '["moca-sbx-test","sandbox-relay",9445]' ]] || fail 'the control Service'
[[ "$(robj NetworkPolicy sandbox-relay-control | jq -c '[.spec.ingress[] | [.from[].podSelector.matchLabels.app, .ports[].port]]')" == '[["moca-control-plane",9445]]' ]] || fail 'the control listener admits more than the control plane'
[[ "$(robj NetworkPolicy moca-control-plane-to-relay-control | jq -c '[.spec.egress[] | [.to[].podSelector.matchLabels.app, .ports[].port]]')" == '[["sandbox-relay",9445]]' ]] || fail "the control plane's egress to the listener"
pass 'release on: a kept 64-hex token in moca-relay-release alone (labelled, never in argv), the component, the listener, its Service and NetworkPolicies, both pods rolled, moca-mu1 untouched'

run_setup export SBX_RELEASE_CONTROL=1 || fail 'release re-run failed'
render
[[ "$(secret_val moca-relay-release MOCA_RELAY_RELEASE_TOKEN)" == "$rt" ]] || fail 'a re-run rotated the release token'
[[ "$(pod_hash sandbox-relay)" == "$relay_on" && "$(pod_hash moca-control-plane)" == "$cp_on" ]] || fail 'a re-run moved a hash'
# The default (#879): unset is on, and renders exactly what 1 does.
cp "$K" "$TMP/release-on.yaml"
run_setup unset SBX_RELEASE_CONTROL || fail "release unset failed: $(cat "$TMP/out")"
cmp -s "$TMP/release-on.yaml" "$K" || fail 'SBX_RELEASE_CONTROL unset differs from 1'
[[ "$(secret_val moca-relay-release MOCA_RELAY_RELEASE_TOKEN)" == "$rt" ]] || fail 'the unset run rotated the release token'
# Rotating it (delete the key, re-run) rolls the relay and the control plane, and leaves moca-mu1.
kubectl patch secret moca-relay-release -n moca-sbx-test --type=merge -p '{"data":{"MOCA_RELAY_RELEASE_TOKEN":null}}' >/dev/null
mu1_before="$(jq -cS '.data' "$MOCK_STATE/secret-moca-mu1.json")"
run_setup export SBX_RELEASE_CONTROL=1 || fail 'the rotating run failed'
render
[[ "$(secret_val moca-relay-release MOCA_RELAY_RELEASE_TOKEN)" =~ ^[0-9a-f]{64}$ && "$(secret_val moca-relay-release MOCA_RELAY_RELEASE_TOKEN)" != "$rt" ]] || fail 'the rotating run did not draw a new token'
[[ "$(pod_hash sandbox-relay)" != "$relay_on" && "$(pod_hash moca-control-plane)" != "$cp_on" ]] || fail 'a rotated release token did not roll both pods'
[[ "$(jq -cS '.data' "$MOCK_STATE/secret-moca-mu1.json")" == "$mu1_before" ]] || fail 'rotating the release token changed moca-mu1'
pass 'a re-run keeps the token and both hashes; rotating it rolls the relay and the control plane, and moca-mu1 does not move'

# Turning it off drops the component and leaves the Secret; the relay goes back to today's objects.
run_setup true || fail 'release off again failed'
render; render_json
[[ -f "$MOCK_STATE/secret-moca-relay-release.json" ]] || fail 'turning release off deleted moca-relay-release'
! grep -q 'relay-release-control' "$K" || fail 'the overlay still names the component after turning it off'
diff <(relay_objects) "$TMP/relay-unset.json" >/dev/null || fail 'after turning release off, the relay objects are not the unset ones'
[[ "$(pod_hash sandbox-relay)" == "$relay_off" ]] || fail 'after turning release off, the relay hash is not the unset one'
pass 'turning release off drops the component, keeps moca-relay-release, and the relay renders as before'

# A kept token that clashes with another bearer, or is malformed, is refused before the stack is applied.
reset_state
run_setup export SBX_RELEASE_CONTROL=1 || fail 'release on (for the clash) failed'
jt="$(secret_val moca-mu1 SH_JANITOR_TOKEN)"
jq --arg v "$(printf '%s' "$jt" | base64 | tr -d '\n')" '.data.MOCA_RELAY_RELEASE_TOKEN = $v' \
  "$MOCK_STATE/secret-moca-relay-release.json" >"$TMP/x" && mv "$TMP/x" "$MOCK_STATE/secret-moca-relay-release.json"
: >"$MOCK_LOG"; rm -f "$K"
! run_setup export SBX_RELEASE_CONTROL=1 || fail 'a release token equal to the janitor token was accepted'
grep -q 'MOCA_RELAY_RELEASE_TOKEN equals another bearer' "$TMP/out" || fail "the clash refusal: $(tail -2 "$TMP/out")"
! grep -qF -- "$jt" "$TMP/out" "$MOCK_LOG" || fail 'the clash refusal printed the token'
[[ ! -f "$K" ]] || fail 'the stack was applied despite the clash'
jq '.data.MOCA_RELAY_RELEASE_TOKEN = ("short" | @base64)' "$MOCK_STATE/secret-moca-relay-release.json" >"$TMP/x" && mv "$TMP/x" "$MOCK_STATE/secret-moca-relay-release.json"
! run_setup export SBX_RELEASE_CONTROL=1 || fail 'a short release token was accepted'
grep -q 'is not 32+ printable characters' "$TMP/out" || fail "the short-token refusal: $(tail -2 "$TMP/out")"
refuse_each reset_state '' 'export SBX_RELEASE_CONTROL=2 => SBX_RELEASE_CONTROL must be unset, 0 or 1' \
  'export SBX_RELEASE_CONTROL=yes => SBX_RELEASE_CONTROL must be unset, 0 or 1'
pass 'a kept release token equal to another bearer, or under 32 characters, is refused naming the key, before the stack is applied; a bad switch is refused'

# On combined too: the sessions' releases need the listener there, and its render holds.
reset_state
GEN0="$GEN"; GEN="$REPO/deploy/sbx/.generated-moca-sbx-combined-test"
run_setup eval "${C[1]} SBX_RELEASE_CONTROL=1" || fail "combined with release failed: $(cat "$TMP/out")"
grep -q -- '- ../../k8s/base/relay-release-control' "$K" || fail 'combined with release does not list the component'
render; render_json
[[ "$(robj Service sandbox-relay-control | jq -r .metadata.namespace)" == moca-sbx-combined-test ]] || fail 'the control Service is not in the combined namespace'
[[ "$(robj Deployment moca-control-plane | jq -r '.spec.template.spec.volumes[] | select(.name == "credentials") | .projected.sources[] | select(.secret.name == "moca-relay-release") | .secret.optional')" == true ]] || fail "combined's control plane does not mount the release token"
GEN="$GEN0"
pass 'SBX_PROFILE=combined with SBX_RELEASE_CONTROL=1 renders the listener in its namespace and mounts the token in the control plane'

# 20. Test users (ADR-0045) behind SBX_TEST_USERS and SBX_TEST_USERS_ENROLLED: the shared secret
#     in moca-test-users alone (kept, never in argv), the count in moca-settings, the enrollment
#     flag in sbx-settings with its Component, the hashes rolling on rotation, off back to today's
#     objects, and the knobs refused on combined.
refuse_each reset_state '' \
  'export SBX_TEST_USERS=x => SBX_TEST_USERS must be a whole number of users, 0-1000' \
  'export SBX_TEST_USERS=1001 => SBX_TEST_USERS must be a whole number of users, 0-1000' \
  'export SBX_TEST_USERS=-1 => SBX_TEST_USERS must be a whole number of users, 0-1000' \
  'export SBX_TEST_USERS_ENROLLED=2 => SBX_TEST_USERS_ENROLLED must be unset or 1' \
  'export SBX_TEST_USERS_ENROLLED=true => SBX_TEST_USERS_ENROLLED must be unset or 1' \
  'export SBX_TEST_USERS_ENROLLED=yes => SBX_TEST_USERS_ENROLLED must be unset or 1' \
  'export SBX_TEST_USERS_ENROLLED=1 => SBX_TEST_USERS_ENROLLED needs SBX_TEST_USERS' \
  'export SBX_TEST_USERS=5 => SBX_TEST_USERS_ACK=i-know-this-is-not-for-production' \
  'export SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production => SBX_TEST_USERS=5 needs SBX_TEST_USERS_ENROLLED=1' \
  'export SBX_ADMIN_SUBJECTS=test:1 => a test:<n> subject in SBX_ALLOWED_SUBJECTS or SBX_ADMIN_SUBJECTS needs SBX_TEST_USERS' \
  'export SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1 SBX_ADMIN_SUBJECTS=test:6 => subject test:6 is outside SBX_TEST_USERS=1..5' \
  'export SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1 SBX_ALLOWED_SUBJECTS=github:1,github:2,test:0 => SBX_ALLOWED_SUBJECTS is required' \
  'export SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1 SBX_ADMIN_SUBJECTS=github:1,test => SBX_ADMIN_SUBJECTS must be'
pass 'the test-user knobs are refused before anything applies: a bad count, a near-miss switch, the flag without a count, the count without the flag, a test subject without a count or outside it'

reset_state
run_setup export SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1 SBX_ADMIN_SUBJECTS=github:1,test:2 || fail "test users on failed: $(cat "$TMP/out")"
[[ -f "$MOCK_STATE/secret-moca-test-users.json" ]] || fail 'no moca-test-users Secret'
[[ "$(secret_val moca-test-users SH_TEST_USER_SECRET)" =~ ^[[:graph:]]{32,}$ ]] || fail 'no kept 32+ printable test-user secret'
! grep -qF -- "$(secret_val moca-test-users SH_TEST_USER_SECRET)" "$MOCK_LOG" "$TMP/out" || fail 'the test-user secret reached argv or the log'
[[ "$(cm moca-settings SH_TEST_USERS)" == 5 ]] || fail 'SH_TEST_USERS is not in moca-settings'
[[ "$(cm moca-settings SH_ADMIN_SUBJECTS)" == 'github:1,test:2' ]] || fail 'SH_ADMIN_SUBJECTS did not keep its test subject'
[[ "$(cm sbx-settings SH_SANDBOX_TEST_USERS_ENROLLED)" == true ]] || fail 'the enrollment flag is not in sbx-settings'
grep -q -- '- ../../k8s/overlays/ocp-sbx/test-users' "$K" || fail 'the test-users Component is not listed'
render; render_json
grep -q 'SH_SANDBOX_TEST_USERS_ENROLLED' "$TMP/render.yaml" || fail 'the rendered control plane has no enrollment env'
[[ "$(robj Deployment moca-control-plane | jq -r '.spec.template.spec.volumes[] | select(.name == "credentials") | .projected.sources[] | select(.secret.name == "moca-test-users") | .secret.optional')" == true ]] ||
  fail 'the credentials volume does not project moca-test-users as an optional source'
cp_hash="$(pod_hash moca-control-plane)"
sec="$(secret_val moca-test-users SH_TEST_USER_SECRET)"
pass 'test users on: a kept secret in moca-test-users alone, the count and the flag in the ConfigMaps, the Component listed and rendered'


# A re-run keeps the secret and the hashes; rotating it (the Secret deleted) rolls the control plane.
run_setup export SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1 SBX_ADMIN_SUBJECTS=github:1,test:2 || fail 'the test-users re-run failed'
[[ "$(secret_val moca-test-users SH_TEST_USER_SECRET)" == "$sec" ]] || fail 'a re-run rotated the test-user secret'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'a re-run rolled the control plane'
rm "$MOCK_STATE/secret-moca-test-users.json"
run_setup export SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1 SBX_ADMIN_SUBJECTS=github:1,test:2 || fail 'the rotation run failed'
[[ "$(secret_val moca-test-users SH_TEST_USER_SECRET)" != "$sec" ]] || fail 'a deleted Secret was not regenerated'
render
[[ "$(pod_hash moca-control-plane)" != "$cp_hash" ]] || fail 'a rotated test-user secret did not roll the control plane'
! grep -qF -- "$sec" "$MOCK_LOG" || fail 'the old test-user secret reached argv'
pass 'a re-run keeps the secret and the hash; deleting the Secret regenerates it and rolls the control plane'

# Turning test users off deletes the Secret, prunes both keys, drops the Component, and renders as
# an off run always did.
run_setup true || fail 'the off run failed'
[[ ! -e "$MOCK_STATE/secret-moca-test-users.json" ]] || fail 'test users off left the moca-test-users Secret'
[[ "$(cm moca-settings SH_TEST_USERS)" == '' ]] || fail 'test users off left SH_TEST_USERS in moca-settings'
[[ "$(cm sbx-settings SH_SANDBOX_TEST_USERS_ENROLLED)" == '' ]] || fail 'test users off left the enrollment flag'
! grep -q 'test-users' "$K" || fail 'test users off left the Component listed'
render
! grep -q 'SH_SANDBOX_TEST_USERS_ENROLLED' "$TMP/render.yaml" || fail 'test users off left the enrollment env rendered'
pass 'test users off: the Secret deleted, both keys pruned, the Component and its env gone'

# A test subject named in a settings list enrols itself: the flag is not needed, and an unset
# SBX_ADMIN_SUBJECTS (optional, set by base_env) must not crash the run under set -u — the
# non-admin test user this feature exists for.
reset_state
run_setup eval 'unset SBX_ADMIN_SUBJECTS; export SBX_ALLOWED_SUBJECTS=github:1,test:2 SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production' \
  || fail "a list-named test user failed: $(cat "$TMP/out")"
[[ "$(cm sbx-settings SH_ALLOWED_SUBJECTS)" == 'github:1,test:2' ]] || fail 'SH_ALLOWED_SUBJECTS did not keep its test subject'
[[ "$(cm moca-settings SH_ADMIN_SUBJECTS)" == '' ]] || fail 'SH_ADMIN_SUBJECTS should be empty'
[[ "$(cm sbx-settings SH_SANDBOX_TEST_USERS_ENROLLED)" != true ]] || fail 'the enrollment flag was set without SBX_TEST_USERS_ENROLLED'
pass 'a test:<n> in SBX_ALLOWED_SUBJECTS enrols itself: no SBX_TEST_USERS_ENROLLED needed, and an unset SBX_ADMIN_SUBJECTS is fine'

# On combined the knobs are refused (this installer keeps test users off there), before anything
# is applied.
reset_state
RW="ghcr.io/example/moca-remote-worker@sha256:$(printf 'a%.0s' {1..64})"
MI="ghcr.io/example/moca@sha256:$(printf 'b%.0s' {1..64})"
! run_setup eval "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_NAMESPACE=moca-sbx-combined-test SBX_SANDBOX_IMAGE=$RW SBX_IMAGE=$MI SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1" ||
  fail 'SBX_TEST_USERS was accepted on combined'
grep -q 'SBX_TEST_USERS is not supported with SBX_PROFILE=combined' "$TMP/out" || fail "the combined refusal: $(tail -2 "$TMP/out")"
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail 'the combined refusal changed something first'
pass 'SBX_TEST_USERS with SBX_PROFILE=combined: refused before anything applies'

# #907: the workspace drive is each snapshot's (build-snapshot.sh --workspace-mb), so setup.sh no longer
# refuses an SBX_WORKSPACE_IMAGE_MB above 2048: it is only the per-sandbox size of the disk check and the
# bundle's legacy line, which install-host.sh replaces with the snapshot's drive.
reset_state
run_setup export SBX_WORKSPACE_IMAGE_MB=4096 || fail "SBX_WORKSPACE_IMAGE_MB=4096 was refused: $(tail -2 "$TMP/out")"
grep -qx 'SH_WORKSPACE_IMAGE_MB=4096' "$GEN/workers/sbx_default/worker.env" || fail 'the bundle does not carry SBX_WORKSPACE_IMAGE_MB=4096'
pass 'SBX_WORKSPACE_IMAGE_MB=4096 (above the old fixed 2048) is accepted when the disk check holds'

# 21. Each pod's settings hash covers what that pod reads (#1214). A shim openssl keeps each `dgst`
#     input, so what each hash covers is read back from the run, not recomputed here. The guard:
#     every moca-settings or sbx-settings key the rendered control plane (and, on combined, the
#     supervisor) maps, base and overlay alike, that the run writes is a line of SETTINGS_HASH's
#     input, with its value, and likewise every key the relay maps in RELAY_HASH's; so an edit that
#     drops a key the control plane reads from its hash fails here. SH_SANDBOX_MAX_INFLIGHT, which
#     only the relay reads, is in the relay's input alone.
mkdir -p "$TMP/dgstssl"
printf '#!/usr/bin/env bash\nif [[ "$1" == dgst ]]; then f="$MOCK_DGST/$(ls "$MOCK_DGST" | wc -l | tr -d " ")"; cat >"$f"; exec %q "$@" <"$f"; fi\nexec %q "$@"\n' \
  "$REAL_OPENSSL" "$REAL_OPENSSL" >"$TMP/dgstssl/openssl"
chmod +x "$TMP/dgstssl/openssl"
# dgst_run ARGS...: run_setup with the shim, the dgst inputs in $TMP/dgst; then CP_IN and RELAY_IN
# name the control plane's and the relay's hash inputs.
dgst_run() {
  rm -rf "$TMP/dgst"; mkdir -p "$TMP/dgst"
  run_setup eval "export PATH=\"$TMP/dgstssl:\$PATH\" MOCK_DGST=\"$TMP/dgst\"; $*" || fail "the run failed: $*"
  CP_IN="$(grep -la '^SH_ALLOWED_SUBJECTS=' "$TMP"/dgst/* | head -1)"
  RELAY_IN="$(for f in "$TMP"/dgst/*; do ! grep -aqxF 'SH_SANDBOX_TOKEN_ISSUER=sbx-control-plane' < <(head -n 1 "$f") || echo "$f"; done | head -1)"
  [[ -n "$CP_IN" && -n "$RELAY_IN" && "$CP_IN" != "$RELAY_IN" ]] || fail 'the shim did not catch both hash inputs'
}
# mapped DEPLOYMENT CONTAINER: the moca-settings and sbx-settings keys that container maps, one
# 'map key' per line; it must not read either map whole (envFrom), or every key would count.
mapped() {
  local c
  c="$(robj Deployment "$1" | jq -c --arg c "$2" '.spec.template.spec.containers[] | select(.name == $c)')"
  [[ -n "$c" ]] || fail "no container $2 in Deployment $1"
  ! jq -e '[.envFrom[]?.configMapRef.name] | any(. == "moca-settings" or . == "sbx-settings")' <<<"$c" >/dev/null ||
    fail "$1 reads a settings map whole (envFrom): hash every key, or map them one by one"
  jq -r '.env[]?.valueFrom.configMapKeyRef | select(. != null) | select(.name == "moca-settings" or .name == "sbx-settings") | "\(.name) \(.key)"' <<<"$c"
}
# covered INPUT DEPLOYMENT CONTAINER: every key the container maps that the run wrote is a line of
# INPUT (with its value when one line); prints how many were checked.
covered() {
  local input="$1" map key v n=0 refs
  refs="$(mapped "$2" "$3")"
  while read -r map key; do
    [[ -n "$key" ]] || continue
    jq -e --arg k "$key" '.data | has($k)' "$MOCK_STATE/configmap-$map.json" >/dev/null || continue
    v="$(cm "$map" "$key")"
    if [[ "$v" == *$'\n'* ]]; then grep -q "^$key=" "$input"; else grep -qxF -- "$key=$v" "$input"; fi ||
      fail "$2 maps $map/$key, but its settings hash does not cover it"
    n=$((n + 1))
  done <<<"$refs"
  [[ "$n" -gt 0 ]] || fail "no settings key checked for $2"
  echo "$n"
}
reset_state
dgst_run "export SBX_MAX_CONCURRENT_CREATES=8 SBX_EGRESS_CREDENTIALS=1 SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS=kvm-a SBX_TEMPLATE_AUTO_INSTALL=1 SBX_WORKER_TOKEN_TTL_S=86400 SBX_TEST_USERS=5 SBX_TEST_USERS_ACK=i-know-this-is-not-for-production SBX_TEST_USERS_ENROLLED=1"
render; render_json
# One assignment per line: in `a="$(x)" b="$(y)"` only y's status counts, so x's fail would be lost.
n_cp="$(covered "$CP_IN" moca-control-plane control-plane)"
n_relay="$(covered "$RELAY_IN" sandbox-relay sandbox-relay)"
! grep -q '^SH_SANDBOX_MAX_INFLIGHT=' "$CP_IN" || fail 'the control plane'"'"'s settings hash covers the relay-only SH_SANDBOX_MAX_INFLIGHT'
grep -qx 'SH_SANDBOX_MAX_INFLIGHT=2' "$RELAY_IN" || fail 'the relay'"'"'s settings hash does not cover SH_SANDBOX_MAX_INFLIGHT'
m="$(mapped moca-control-plane control-plane)"
! grep -q ' SH_SANDBOX_MAX_INFLIGHT$' <<<"$m" || fail 'the control plane maps SH_SANDBOX_MAX_INFLIGHT: it is no longer relay-only'
pass "each pod's settings hash covers every settings key it maps ($n_cp for the control plane, $n_relay for the relay), and the in-flight cap is the relay's alone"

# The same guard on combined, for the control plane and the supervisor (both on SETTINGS_HASH).
rm -rf "$MOCK_STATE"; mkdir -p "$MOCK_STATE"; : >"$MOCK_LOG"
GEN0="$GEN"; GEN="$REPO/deploy/sbx/.generated-moca-sbx-combined-test"; rm -rf "$GEN"
RW="ghcr.io/example/moca-remote-worker@sha256:$(printf 'a%.0s' {1..64})"
MI="ghcr.io/example/moca@sha256:$(printf 'b%.0s' {1..64})"
dgst_run "export SBX_PROFILE=combined SBX_MOCA_HOST=moca.apps.example.invalid SBX_NAMESPACE=moca-sbx-combined-test SBX_SANDBOX_IMAGE=$RW SBX_IMAGE=$MI"
render; render_json
n_cp="$(covered "$CP_IN" moca-control-plane control-plane)"
n_relay="$(covered "$RELAY_IN" sandbox-relay sandbox-relay)"
n_sup=0
[[ -n "$(robj Deployment moca-supervisor)" ]] || fail 'combined renders no moca-supervisor'
for c in $(robj Deployment moca-supervisor | jq -r '.spec.template.spec.containers[].name'); do
  m="$(mapped moca-supervisor "$c")"
  [[ -n "$m" ]] || continue
  n="$(covered "$CP_IN" moca-supervisor "$c")"
  n_sup=$((n_sup + n))
done
! grep -q '^SH_SANDBOX_MAX_INFLIGHT=' "$CP_IN" || fail 'on combined, the control plane'"'"'s settings hash covers SH_SANDBOX_MAX_INFLIGHT'
GEN="$GEN0"
pass "on combined too: the control plane's ($n_cp keys), the supervisor's ($n_sup) and the relay's ($n_relay) settings hashes cover every key each maps"

# A change to the in-flight cap alone rolls the relay and leaves the control plane be; a change to a
# key the control plane reads (the idle ceiling) still rolls the control plane.
reset_state
run_setup true || fail 'the baseline run failed'
render
cp_hash="$(pod_hash moca-control-plane)" relay_hash="$(pod_hash sandbox-relay)"
run_setup export SBX_MAX_INFLIGHT=3 || fail "SBX_MAX_INFLIGHT=3 failed: $(tail -2 "$TMP/out")"
[[ "$(cm sbx-settings SH_SANDBOX_MAX_INFLIGHT)" == 3 ]] || fail 'the in-flight cap did not reach sbx-settings'
render
[[ "$(pod_hash sandbox-relay)" != "$relay_hash" ]] || fail 'a change to the in-flight cap did not roll the relay'
[[ "$(pod_hash moca-control-plane)" == "$cp_hash" ]] || fail 'a change to the in-flight cap alone rolled the control plane (#1214)'
run_setup export SBX_MAX_INFLIGHT=3 SBX_IDLE_CEILING_S=900 || fail "SBX_IDLE_CEILING_S=900 failed: $(tail -2 "$TMP/out")"
render
[[ "$(pod_hash moca-control-plane)" != "$cp_hash" ]] || fail 'a change to the idle ceiling did not roll the control plane'
pass 'SBX_MAX_INFLIGHT alone rolls the relay and leaves the control plane'"'"'s hash as it was; the idle ceiling still rolls the control plane'

# 22. SBX_TEMPLATE_POLICY_FILE (#1133): the template policy written at install or upgrade through the
#     control plane's own PUT /v1/policy, a compare-and-set with ?expect=, with the installer
#     bearer SH_INSTALLER_TOKEN over `kubectl exec` (the mock's fake control plane) -- no login.
cat >"$TMP/pol-default.json" <<'JSON'
{"schema":"moca.policy/v1","profiles":{"base":{"requires":["X1"],"envelope":{"maxGuestMb":4096}}},"defaultProfile":"base","allowedRegistries":["<default>"],"trustedGateRecords":[],"quota":{"templates":3,"buildsQueued":2,"active":2}}
JSON
# Widened: a registry and a larger envelope (a settings admin's change, made with no login).
jq -c '.allowedRegistries += ["registry.example.invalid"] | .profiles.base.envelope.maxGuestMb = 8192' \
  "$TMP/pol-default.json" >"$TMP/pol-wide.json"
pol_reset() { reset_state; cp "$TMP/pol-default.json" "$MOCK_STATE/cp-default.json"; }
reqs() { cat "$MOCK_STATE/policy-requests.log" 2>/dev/null || true; }
applied_digest() { cm sbx-policy-applied SH_POLICY_DIGEST 2>/dev/null || true; }
stored() { jq -cS . "$MOCK_STATE/cp-policy.json"; }
PS=(export SBX_TEMPLATE_STORE=1)

# Refused before anything is applied: a file that is not one policy object, a missing file, no
# store, and the acknowledgement's own value or use without a file.
printf '{"schema": "moca.policy/v1", "profiles": {' >"$TMP/pol-trunc.json"
printf '{"schema":"moca.policy/v1","profiles":{}}\n{"schema":"x","profiles":{}}\n' >"$TMP/pol-two.json"
printf '[{"schema":"moca.policy/v1","profiles":{}}]\n' >"$TMP/pol-array.json"
printf '{"schema":"moca.policy/v1","defaultProfile":"base"}\n' >"$TMP/pol-noprof.json"
printf '{"policy":{"schema":1,"profiles":{}},"digest":"sha256:x"}\n' >"$TMP/pol-badview.json"
: >"$TMP/pol-empty.json"
refuse_each 'pol_reset' 'export SBX_TEMPLATE_STORE=1; ' \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/pol-trunc.json => is not one JSON value" \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/pol-two.json => is not one JSON value" \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/pol-empty.json => is not one JSON value" \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/pol-array.json => is not a policy" \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/pol-noprof.json => is not a policy" \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/pol-badview.json => is not a policy" \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/nope.json => must name a readable file" \
  "export SBX_TEMPLATE_STORE=0 SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json => needs the template store" \
  "export SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json SBX_ACK_POLICY=yes => SBX_ACK_POLICY must be unset or 1" \
  "export SBX_ACK_POLICY=1 => SBX_ACK_POLICY needs SBX_TEMPLATE_POLICY_FILE"
[[ -z "$(reqs)" && ! -e "$MOCK_STATE/cp-policy.json" ]] || fail 'a refused policy file reached the control plane'
pass 'a policy file that is not one JSON object with a schema and profiles, a missing file, no store, and a bad SBX_ACK_POLICY are refused before anything is applied'

# Absent: no policy call, nothing new applied or rendered.
pol_reset
run_setup "${PS[@]}" || fail "store on without a policy file failed: $(tail -2 "$TMP/out")"
! grep -qE '^kubectl (exec|get pods)' "$MOCK_LOG" || fail 'no SBX_TEMPLATE_POLICY_FILE, yet the run called the control plane'
[[ -z "$(reqs)" ]] || fail "no SBX_TEMPLATE_POLICY_FILE, yet requests: $(reqs)"
[[ ! -e "$MOCK_STATE/configmap-sbx-policy-applied.json" ]] ||
  fail 'no SBX_TEMPLATE_POLICY_FILE, yet sbx-policy-applied was applied'
! grep -q 'sbx-policy-applied' "$MOCK_STATE/applies.log" || fail 'the absent input applied a policy object'
! grep -q 'template policy' "$TMP/out" || fail 'the absent input logged a policy step'
render
cp_hash0="$(pod_hash moca-control-plane)"
pass 'SBX_TEMPLATE_POLICY_FILE unset: no policy call, no sbx-policy-applied'

# A new store and a valid file: one read, one write with ?expect= the read digest, the diff shown,
# the new digest printed and kept. The installer bearer never reaches argv or the log. Over the
# state of the run above: the input adds no credential, so the control plane does not roll.
run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" || fail "a valid policy file failed: $(tail -5 "$TMP/out")"
d0="sha256:$(jq -cS . "$TMP/pol-default.json" | tr -d '\n' | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)"
d1="sha256:$(jq -cS . "$TMP/pol-wide.json" | tr -d '\n' | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)"
[[ "$(reqs)" == "moca-control-plane-1 GET /v1/policy"$'\n'"moca-control-plane-1 POST /v1/policy/dry-run?expect=$d0"$'\n'"moca-control-plane-1 PUT /v1/policy?expect=$d0" ]] ||
  fail "a valid file did not make exactly one read, one dry run and one compare-and-set write on the ready pod: $(reqs)"
[[ "$(stored)" == "$(jq -cS . "$TMP/pol-wide.json")" ]] || fail "the control plane did not get the file's policy: $(stored)"
grep -qF "template policy written: digest $d1" "$TMP/out" || fail "the new digest is not printed: $(grep 'template policy' "$TMP/out")"
grep -qF "was $d0" "$TMP/out" || fail 'the old digest is not printed'
grep -qF "template policy: the control plane's dry run admits the write (digest $d1)" "$TMP/out" ||
  fail "the control plane's verdict is not printed: $(grep 'template policy' "$TMP/out")"
grep -qF '+    "registry.example.invalid"' "$TMP/out" && grep -qF -- '-        "maxGuestMb": 4096' "$TMP/out" &&
  grep -qF '+        "maxGuestMb": 8192' "$TMP/out" || fail "the run does not show what the file changes: $(cat "$TMP/out")"
[[ "$(applied_digest)" == "$d1" ]] || fail "sbx-policy-applied does not hold the written digest: $(applied_digest)"
[[ "$(cm sbx-policy-applied SH_POLICY_APPLIED_BY)" == unknown ]] || fail 'a cluster that does not answer whoami is not recorded as unknown'
[[ "$(cm sbx-policy-applied SH_POLICY_APPLIED_AT)" =~ ^20[0-9]{2}-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z$ ]] ||
  fail "sbx-policy-applied has no UTC time: $(cm sbx-policy-applied SH_POLICY_APPLIED_AT)"
ptok="$(secret_val moca-mu1 SH_INSTALLER_TOKEN)"
[[ "$ptok" =~ ^[0-9a-f]{64}$ ]] || fail 'no 64-hex SH_INSTALLER_TOKEN in moca-mu1'
! grep -qF "$ptok" "$MOCK_LOG" "$TMP/out" || fail 'the installer bearer reached argv or the log'
! grep -rqF "$ptok" "$GEN" || fail 'the installer bearer reached the generated overlay or a bundle'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash0" ]] || fail 'the policy input rolled the control plane'
cp_hash1="$cp_hash0"
pass 'a valid file on a new store: one GET, one dry run and one PUT ?expect=<read digest> on the ready pod with the installer bearer, the verdict, the diff and the new digest printed and kept, the bearer never in argv, nothing rolled'

# Re-run with the same file: a read and nothing written; the hash is kept.
pvc_class moca-sbx-templates ''
run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" || fail "the re-run failed: $(tail -3 "$TMP/out")"
[[ "$(reqs | grep -c PUT)" == 1 && "$(reqs | grep -c POST)" == 1 && "$(reqs | grep -c GET)" == 2 ]] || fail "the re-run wrote or checked again: $(reqs)"
grep -qF "template policy: no change" "$TMP/out" || fail 'the re-run does not say no change'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash1" ]] || fail 'the re-run rolled the control plane'
# Unset later: nothing is called, and the hash (and the pod) stay.
: >"$MOCK_STATE/policy-requests.log"
run_setup "${PS[@]}" || fail 'a run without the file after one with it failed'
[[ -z "$(reqs)" ]] || fail "the file unset, yet requests: $(reqs)"
! grep -q 'template policy' "$TMP/out" || fail 'the file unset, yet a policy step was logged'
render
[[ "$(pod_hash moca-control-plane)" == "$cp_hash1" && "$(secret_val moca-mu1 SH_INSTALLER_TOKEN)" == "$ptok" ]] ||
  fail 'unsetting the file rotated the installer bearer or rolled the control plane'
pass 'the same file again writes nothing and rolls nothing; unset later, no call and nothing rolled'

# A changed file over the policy this script wrote last: written with no acknowledgement. The file
# may also be `mocactl sbx policy --json` output: its "policy" is what is written.
jq -c '{policy: (.quota.templates = 5), digest: "sha256:'"$(printf '0%.0s' {1..64})"'", record: "x"}' "$TMP/pol-wide.json" >"$TMP/pol-view.json"
: >"$MOCK_STATE/policy-requests.log"
run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-view.json" MOCK_WHOAMI=system:admin || fail "a changed file over our own policy failed: $(tail -3 "$TMP/out")"
[[ "$(reqs)" == "moca-control-plane-1 GET /v1/policy"$'\n'"moca-control-plane-1 POST /v1/policy/dry-run?expect=$d1"$'\n'"moca-control-plane-1 PUT /v1/policy?expect=$d1" ]] || fail "the changed file: $(reqs)"
[[ "$(stored)" == "$(jq -cS .policy "$TMP/pol-view.json")" ]] || fail 'the view file did not write its policy'
d2="$(applied_digest)"
[[ "$d2" != "$d1" && "$d2" =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'the changed file did not update sbx-policy-applied'
[[ "$(cm sbx-policy-applied SH_POLICY_APPLIED_BY)" == system:admin ]] || fail "sbx-policy-applied does not name who ran it: $(cm sbx-policy-applied SH_POLICY_APPLIED_BY)"
pass 'a changed file over the policy this script wrote last is written as a compare-and-set, no acknowledgement, who ran it recorded; mocactl sbx policy --json output is taken'

# Drift: an admin changed the stored policy through the API since (a quota override here). The
# file does not silently replace it: refused, the diff shown, nothing written; SBX_ACK_POLICY=1
# makes the file win, with a warning.
jq -c '.quotaBySubject = {"github:7": {"templates": 9, "buildsQueued": 1, "active": 1}}' "$MOCK_STATE/cp-policy.json" >"$TMP/drift.json"
cp "$TMP/drift.json" "$MOCK_STATE/cp-policy.json"
: >"$MOCK_STATE/policy-requests.log"
! run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" || fail 'a drifted policy was replaced without SBX_ACK_POLICY'
grep -q 'template policy not written: the stored policy is not the one this script wrote last' "$TMP/out" &&
  grep -q 'SBX_ACK_POLICY=1' "$TMP/out" && grep -q 'quotaBySubject' "$TMP/out" || fail "the drift refusal does not say why: $(tail -3 "$TMP/out")"
grep -qF -- '-  "quotaBySubject": {' "$TMP/out" || fail 'the drift refusal does not show the override the file would drop'
! reqs | grep -q PUT || fail 'the drift refusal wrote'
[[ "$(jq -cS . "$MOCK_STATE/cp-policy.json")" == "$(jq -cS . "$TMP/drift.json")" && "$(applied_digest)" == "$d2" ]] ||
  fail 'the drift refusal changed the policy or sbx-policy-applied'
grep -q 'sbx-template-hosts' "$MOCK_STATE/applies.log" || fail 'the drift refusal came before the rest of the run was applied'
run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" SBX_ACK_POLICY=1 || fail "SBX_ACK_POLICY=1 failed: $(tail -3 "$TMP/out")"
grep -q 'WARNING: SBX_ACK_POLICY=1' "$TMP/out" || fail 'the acknowledged replacement is not warned'
[[ "$(stored)" == "$(jq -cS . "$TMP/pol-wide.json")" && "$(applied_digest)" == "$d1" ]] || fail 'SBX_ACK_POLICY=1 did not write the file'
pass 'a policy an admin changed since is refused with the diff (quota overrides named), nothing written; SBX_ACK_POLICY=1 writes the file, warned'

# An existing store this script never wrote a policy to: the stored policy may be an admin's, so
# the same acknowledgement is asked.
pol_reset
pvc_class moca-sbx-templates ''
! run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" || fail 'an existing store was written without SBX_ACK_POLICY'
grep -q 'has not written a policy to this template store before' "$TMP/out" || fail "the existing-store refusal does not say why: $(tail -2 "$TMP/out")"
[[ ! -e "$MOCK_STATE/cp-policy.json" ]] || fail 'the existing-store refusal wrote'
pass 'an existing store with no policy written by this script asks for SBX_ACK_POLICY, nothing written'

# The control plane's dry run refuses the write: its verdict printed, no PUT tried, nothing written.
pol_reset
! run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" MOCK_DRY_STATUS=403 || fail 'a write the dry run refuses passed'
grep -q "the control plane's dry run refuses it: 403 forbidden: widening the template policy needs an admin" "$TMP/out" ||
  fail "the dry run's refusal is not printed: $(tail -2 "$TMP/out")"
grep -qF '+    "registry.example.invalid"' "$TMP/out" || fail 'the dry run refusal came without the diff'
[[ "$(reqs | grep -c POST)" == 1 ]] && ! reqs | grep -q PUT || fail "a write the dry run refused was tried: $(reqs)"
[[ ! -e "$MOCK_STATE/cp-policy.json" && -z "$(applied_digest)" ]] || fail 'a dry run refusal changed the policy or sbx-policy-applied'
# A control plane with no dry run (before 1.55.0): said, and the diff is the preview; the write goes on.
pol_reset
run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" MOCK_NO_DRY_RUN=1 || fail "no dry run route failed the run: $(tail -2 "$TMP/out")"
grep -q 'this control plane has no dry run (before API 1.55.0)' "$TMP/out" || fail 'a missing dry run is not said'
[[ "$(stored)" == "$(jq -cS . "$TMP/pol-wide.json")" ]] || fail 'with no dry run route, the file was not written'
# What a trust removal would make private is printed from the dry run, before the write.
pol_reset
run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" MOCK_NARROWED='[{"template":"tpl-a","buildId":"b-1"}]' ||
  fail "a narrowing dry run failed: $(tail -2 "$TMP/out")"
grep -qx '  would be private: tpl-a build b-1' "$TMP/out" || fail "the dry run's narrowed builds are not printed: $(cat "$TMP/out")"
pass "the control plane's dry run: a refusal stops the run before any PUT, with the diff and its reason; no dry run route (404) falls back to the diff; narrowed builds are printed"

# The control plane refuses the PUT after an admitting dry run (it changed in between): nothing
# written, its reason printed.
pol_reset
! run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" MOCK_PUT_STATUS=400 || fail 'a refused PUT passed'
grep -q 'PUT /v1/policy answered 400 invalid_request: profiles.base.envelope.maxGuestMb' "$TMP/out" || fail "the refusal is not printed: $(tail -2 "$TMP/out")"
[[ ! -e "$MOCK_STATE/cp-policy.json" && -z "$(applied_digest)" ]] || fail 'a refused PUT changed the policy or sbx-policy-applied'
# No ready control-plane pod: refused, nothing called.
pol_reset
! run_setup "${PS[@]}" "SBX_TEMPLATE_POLICY_FILE=$TMP/pol-wide.json" MOCK_NO_CP_POD=1 || fail 'no ready pod, yet the run passed'
grep -q 'no ready moca-control-plane pod' "$TMP/out" && [[ -z "$(reqs)" ]] || fail "no ready pod: $(tail -2 "$TMP/out")"
pass 'a PUT the control plane refuses, and no ready pod, fail the run with the reason, nothing written'

# 23. SBX_CP_MEMORY_MI and SBX_CP_HEAP_MI (#1331): the control plane's memory limit, its request and
# Node's heap ceiling, together. Unset, the base's values render and the entrypoint sizes the heap.
cp_mem() { robj Deployment moca-control-plane | jq -r '.spec.template.spec.containers[] | select(.name == "control-plane") | [.resources.requests.memory, .resources.limits.memory, ([.env[]? | select(.name == "NODE_OPTIONS") | .value] | join(","))] | join(" ")'; }
reset_state
run_setup true || fail "the run without SBX_CP_MEMORY_MI failed: $(tail -2 "$TMP/out")"
render; render_json
[[ "$(cp_mem)" == '256Mi 512Mi ' ]] || fail "unset, the base's values should render with no NODE_OPTIONS: '$(cp_mem)'"
cp_hash0="$(pod_hash moca-control-plane)" relay_hash0="$(pod_hash sandbox-relay)"
run_setup export SBX_CP_MEMORY_MI=2048 || fail "SBX_CP_MEMORY_MI=2048 failed: $(tail -2 "$TMP/out")"
render; render_json
[[ "$(cp_mem)" == '1024Mi 2048Mi --max-old-space-size=1536' ]] || fail "2048: '$(cp_mem)'"
[[ "$(pod_hash moca-control-plane)" == "$cp_hash0" && "$(pod_hash sandbox-relay)" == "$relay_hash0" ]] ||
  fail 'SBX_CP_MEMORY_MI moved a settings hash: it is in no setting'
[[ "$(robj Deployment moca-control-plane | jq -r '.spec.template.spec.containers[] | select(.name == "control-plane") | [.resources.requests.cpu, .resources.limits.cpu] | join(" ")')" == '100m 500m' ]] ||
  fail 'the CPU request and limit did not survive the merge'
[[ "$(robj Deployment moca-control-plane | jq '[.spec.template.spec.containers[] | select(.name == "control-plane") | .env[] | select(.name == "SH_ROUTE_PROFILE")] | length')" == 1 ]] ||
  fail 'the env merge lost the overlay settings'
[[ "$(robj Deployment moca-control-plane | jq '[.spec.template.spec.containers[] | select(.name == "control-plane") | .env[] | select(.name == "CONTAINER_MEMORY_LIMIT_MI")] | length')" == 1 ]] ||
  fail "the env merge lost the entrypoint's Downward API limit"
render_a="$(robj Deployment moca-control-plane)"
run_setup export SBX_CP_MEMORY_MI=2048 || fail "the second SBX_CP_MEMORY_MI=2048 run failed: $(tail -2 "$TMP/out")"
render; render_json
[[ "$(robj Deployment moca-control-plane)" == "$render_a" ]] || fail 'the same input rendered another control plane'
run_setup export SBX_CP_MEMORY_MI=1024 SBX_CP_HEAP_MI=700 || fail "an explicit heap failed: $(tail -2 "$TMP/out")"
render; render_json
[[ "$(cp_mem)" == '512Mi 1024Mi --max-old-space-size=700' ]] || fail "1024/700: '$(cp_mem)'"
# The heap may reach three quarters of the limit, the entrypoint's own rule, and no further.
run_setup export SBX_CP_MEMORY_MI=2048 SBX_CP_HEAP_MI=1536 || fail "2048/1536 (exactly 3/4) failed: $(tail -2 "$TMP/out")"
render; render_json
[[ "$(cp_mem)" == '1024Mi 2048Mi --max-old-space-size=1536' ]] || fail "2048/1536: '$(cp_mem)'"
# A heap 1 MiB under the limit is refused, and the generated bundle and the cluster stay byte for byte.
rm -rf "$TMP/gen-before"; cp -Rp "$GEN" "$TMP/gen-before"
state_before="$(state_hash)" cms_before="$(cat "$MOCK_STATE"/configmap-*.json | { sha256sum 2>/dev/null || shasum -a 256; })"
: >"$MOCK_LOG"
! run_setup export SBX_CP_MEMORY_MI=512 SBX_CP_HEAP_MI=511 || fail '512/511 was accepted: the pod would be OOM-killed'
grep -Eq "SBX_CP_HEAP_MI must be at least 256 and at most three quarters of SBX_CP_MEMORY_MI \\(512\\), 384 MiB \\(heap <= limit \\* 3 / 4.*got '511'" "$TMP/out" ||
  fail "512/511 refused, but not with the three-quarters rule: $(tail -2 "$TMP/out")"
! grep -qE 'apply|patch|delete' "$MOCK_LOG" || fail '512/511 changed something before refusing'
diff -r "$TMP/gen-before" "$GEN" >/dev/null || fail 'the refused 512/511 run changed the generated bundle'
[[ "$(state_hash)" == "$state_before" && "$(cat "$MOCK_STATE"/configmap-*.json | { sha256sum 2>/dev/null || shasum -a 256; })" == "$cms_before" ]] ||
  fail 'the refused 512/511 run changed the Secrets or ConfigMaps'
reset_state
refuse_each reset_state '' \
  'export SBX_CP_MEMORY_MI=256 => SBX_CP_MEMORY_MI must be the control plane.s memory limit in MiB, 512-16384' \
  'export SBX_CP_MEMORY_MI=2Gi => SBX_CP_MEMORY_MI must be' \
  'export SBX_CP_MEMORY_MI=20000 => SBX_CP_MEMORY_MI must be' \
  'export SBX_CP_MEMORY_MI=01024 => SBX_CP_MEMORY_MI must be' \
  'export SBX_CP_HEAP_MI=1024 => SBX_CP_HEAP_MI needs SBX_CP_MEMORY_MI' \
  'export SBX_CP_MEMORY_MI=1024 SBX_CP_HEAP_MI=1024 => SBX_CP_HEAP_MI must be at least 256 and at most three quarters of SBX_CP_MEMORY_MI \(1024\), 768 MiB' \
  'export SBX_CP_MEMORY_MI=1024 SBX_CP_HEAP_MI=128 => SBX_CP_HEAP_MI must be at least 256' \
  'export SBX_CP_MEMORY_MI=2048 SBX_CP_HEAP_MI=1537 => SBX_CP_HEAP_MI must be at least 256 and at most three quarters of SBX_CP_MEMORY_MI \(2048\), 1536 MiB.*got .1537.'
pass 'SBX_CP_MEMORY_MI renders the limit, half as the request and NODE_OPTIONS (3/4 by default), moves no settings hash, keeps the CPU values and the env; unset renders the base; a heap up to 3/4 of the limit is kept, above it (512/511, 2048/1537) refused with the bundle left byte for byte; bad values are refused before anything is applied'

# A retired declared template (host failover plan 5 Task 12, D9 step 7): with the template store, an
# entry may carry "retired": true once its worker was migrated to a store build and the control
# plane retired its build. Its worker leaves SBX_WORKERS, so its static attach token is revoked (an
# explicit null patch) and its bundle deleted, and no SBX_EGRESS_HOSTS entry may list it; the entry
# stays in SH_SANDBOX_TEMPLATES, so the catalog's "differs" check counts it. Without the store the
# list is the catalog, and a retired entry is refused.
reset_state
jq '. + [{"id":"default-w2","worker":"sbx_default_w2","description":"on host 2","tools":["bash"]}]' \
  "$TMP/templates.json" >"$TMP/w2-live.json"
jq '.[2].retired = true' "$TMP/w2-live.json" >"$TMP/w2-retired.json"
run_setup export SBX_TEMPLATE_STORE=1 SBX_WORKERS='sbx_default sbx_py312 sbx_default_w2' \
  SBX_TEMPLATES_FILE="$TMP/w2-live.json" || fail "the run before the retirement failed: $(tail -2 "$TMP/out")"
[[ -n "$(secret_val moca-relay-sandbox-tokens sbx_default_w2)" && -d "$GEN/workers/sbx_default_w2" ]] ||
  fail 'sbx_default_w2 had no token or bundle before its retirement'
w2_tok="$(secret_val moca-relay-sandbox-tokens sbx_default_w2)"
: >"$MOCK_LOG"
run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATES_FILE="$TMP/w2-retired.json" ||
  fail "the retirement run failed: $(tail -2 "$TMP/out")"
! has_key moca-relay-sandbox-tokens sbx_default_w2 || fail "the retired worker's attach token was kept"
grep -qE 'kubectl patch secret moca-relay-sandbox-tokens' "$MOCK_LOG" || fail 'the revocation was not an explicit null patch'
grep -q 'revoking the attach token of worker(s) no longer listed: sbx_default_w2' "$TMP/out" || fail 'the revocation is not named'
[[ -n "$(secret_val moca-relay-sandbox-tokens sbx_default)" && -n "$(secret_val moca-relay-sandbox-tokens sbx_py312)" ]] ||
  fail 'a served worker lost its token'
[[ ! -d "$GEN/workers/sbx_default_w2" ]] || fail "the retired worker's bundle was kept"
cm sbx-settings SH_SANDBOX_TEMPLATES | jq -e 'length == 3 and .[2] == {"id":"default-w2","worker":"sbx_default_w2",
  "description":"on host 2","tools":["bash"],"retired":true}' >/dev/null || fail "SH_SANDBOX_TEMPLATES lost the retired entry: $(cm sbx-settings SH_SANDBOX_TEMPLATES)"
! grep -qF "$w2_tok" "$MOCK_LOG" "$TMP/out" || fail 'the revoked token reached argv or the log'
# A re-run keeps it revoked, and patches nothing more.
: >"$MOCK_LOG"
run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATES_FILE="$TMP/w2-retired.json" || fail 'the re-run failed'
! has_key moca-relay-sandbox-tokens sbx_default_w2 || fail 'a re-run gave the retired worker a token again'
! grep -q 'kubectl patch secret moca-relay-sandbox-tokens' "$MOCK_LOG" || fail 'a re-run revoked again'
# With egress credentials: an SBX_EGRESS_HOSTS that no longer lists it passes; one that does is refused.
run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATES_FILE="$TMP/w2-retired.json" SBX_EGRESS_CREDENTIALS=1 \
  SBX_EGRESS_HOSTS='kvm-a=sbx_default,sbx_py312;kvm-b=' SBX_TEMPLATE_HOSTS='kvm-b' ||
  fail "an egress run without the retired worker failed: $(tail -2 "$TMP/out")"
jq '.[1].retired = true' "$TMP/w2-retired.json" >"$TMP/all-but-one.json"
jq 'map(.retired = true)' "$TMP/w2-retired.json" >"$TMP/all-retired.json"
jq '.[2].retired = "yes"' "$TMP/w2-live.json" >"$TMP/retired-string.json"
refuse_each reset_state 'export SBX_TEMPLATE_STORE=1 SBX_TEMPLATES_FILE=$TMP/w2-retired.json; ' \
  "export SBX_TEMPLATE_STORE=0 => template 'default-w2' is retired, which needs the template store \\(SBX_TEMPLATE_STORE=1\\)" \
  "unset SBX_TEMPLATE_STORE => template 'default-w2' is retired, which needs the template store" \
  "export SBX_WORKERS='sbx_default sbx_py312 sbx_default_w2' => template 'default-w2' is retired: its worker 'sbx_default_w2' must leave SBX_WORKERS, so its attach token is revoked" \
  "export SBX_EGRESS_CREDENTIALS=1 SBX_EGRESS_HOSTS='kvm-a=sbx_default,sbx_py312;kvm-b=sbx_default_w2' => worker 'sbx_default_w2' is retired \\(template default-w2\\): drop it from SBX_EGRESS_HOSTS" \
  "export SBX_TEMPLATES_FILE=$TMP/all-retired.json SBX_WORKERS=sbx_nt => serves no template: at least one entry must not be retired" \
  "export SBX_TEMPLATES_FILE=$TMP/retired-string.json SBX_WORKERS='sbx_default sbx_py312 sbx_default_w2' => is not a non-empty list of \\{id, worker, description, tools\\[, retired\\]\\}"
run_setup export SBX_TEMPLATE_STORE=1 SBX_TEMPLATES_FILE="$TMP/all-but-one.json" SBX_WORKERS=sbx_default ||
  fail "two retired entries beside one served failed: $(tail -2 "$TMP/out")"
pass 'a retired entry (with the store) leaves SBX_WORKERS: its token revoked by a null patch, its bundle gone, the entry kept; refused without the store, in SBX_WORKERS or SBX_EGRESS_HOSTS, or as the only kind'
