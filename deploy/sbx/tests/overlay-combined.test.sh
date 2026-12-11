#!/usr/bin/env bash
# Renders deploy/k8s/overlays/ocp-combined with the real `kubectl kustomize` (no cluster needed) and
# asserts what the combined control plane needs (docs/specs/2026-11-05-combined-control-plane-
# design.md §3.6): the harness's supervisor beside SBX0's relay Routes and template store, the
# control plane on the combined profile with both profiles' credentials, the relay taking both Exec
# callers, one namespace, every address in it, and NO cluster-scoped object.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
command -v kubectl >/dev/null || { echo "FAIL: kubectl is required (kubectl kustomize)" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq is required" >&2; exit 1; }
TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT
OUT="$TMPD/render.yaml" JSON="$TMPD/render.json"
kubectl kustomize "$ROOT/deploy/k8s/overlays/ocp-combined" >"$OUT"
KUBECONFIG=/dev/null kubectl label --local -f "$OUT" combined-render- -o json | jq -s . >"$JSON"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }
q() { local f="$1"; shift; jq -r "$@" "$f" "$JSON"; }
obj() { q '.[] | select(.kind == $k and .metadata.name == $n)' --arg k "$1" --arg n "$2" -c; }
has() { [[ -n "$(obj "${1%%/*}" "${1#*/}")" ]] || fail "missing $1"; }
env_of() { # env_of KIND NAME CONTAINER VAR -> its literal value, or "<ref>" when from a source
  obj "$1" "$2" | jq -r --arg c "$3" --arg v "$4" \
    '.spec.template.spec.containers[] | select(.name == $c) | .env[]? | select(.name == $v) | (.value // "<ref>")'
}

[[ "$(q 'length')" -gt 0 ]] || fail 'the render converted to no objects'

for o in Deployment/moca-control-plane Deployment/moca-supervisor Deployment/sandbox-relay \
  StatefulSet/redis Route/moca Route/moca-api Route/moca-relay Route/sbx-exec \
  PersistentVolumeClaim/moca-sbx-templates PersistentVolumeClaim/moca-credentials \
  Service/sandbox-relay-exec Service/sbx-relay-exec-tls; do
  has "$o"
done
[[ -z "$(obj Route moca-control-plane)" ]] || fail 'a second API Route (moca-control-plane) is rendered'
pass 'renders the supervisor and its Route beside the relay Routes, one API Route, the template store '

# Namespaced only: the scope a namespace grant covers.
n="$(q '[.[] | select(.kind | test("^(Namespace|ClusterRole|ClusterRoleBinding|SecurityContextConstraints|PersistentVolume|StorageClass|CustomResourceDefinition)$"))] | length')"
[[ "$n" == 0 ]] || fail "renders $n cluster-scoped objects"
[[ "$(q '[.[] | .metadata.namespace] | unique | join(",")')" == moca-sbx-combined ]] || fail 'more than one namespace'
! grep -q 'moca-single' "$OUT" || fail 'an address still names the ocp-single placeholder'
pass 'renders no cluster-scoped object, one namespace, and no address of another'

[[ "$(env_of Deployment moca-control-plane control-plane SH_ROUTE_PROFILE)" == combined ]] || fail 'the control plane is not on the combined profile'
[[ "$(env_of Deployment moca-control-plane control-plane SH_ALLOWED_SUBJECTS)" == '<ref>' ]] || fail 'no SH_ALLOWED_SUBJECTS'
[[ "$(env_of Deployment moca-control-plane control-plane SH_PROVENANCE_DIR)" == /var/lib/moca/templates ]] || fail 'no template store'
items="$(obj Deployment moca-control-plane | jq -r '.spec.template.spec.volumes[] | select(.name == "credentials") | .projected.sources[] | (.secret.items // [])[] | .key' | sort | tr '\n' ' ')"
for k in SH_CREDENTIAL_KEK SH_EXCHANGE_TOKEN SH_JANITOR_TOKEN SH_SESSION_TOKEN_PRIVATE_KEY; do
  [[ " $items" == *" $k "* ]] || fail "the control plane does not mount $k"
done
[[ " $items" == *" SH_INSTALLER_TOKEN "* ]] || fail 'the control plane does not mount SH_INSTALLER_TOKEN (the members API bearer setup.sh generates on both profiles)'
oidc="$(obj Deployment moca-control-plane | jq -r '.spec.template.spec.volumes[] | select(.name == "credentials") | .projected.sources[] | select(.secret.name == "moca-oidc") | "\(.secret.optional)/\([(.secret.items // [])[] | .key] | join(","))"')"
[[ "$oidc" == true/SH_OIDC_CLIENT_SECRET ]] || fail "the control plane has no optional moca-oidc source (SH_OIDC_CLIENT_SECRET), got '$oidc'"
# The deploy-time policy bearer (#1133), optional like moca-oidc: only a stack that set
# SBX_TEMPLATE_POLICY_FILE has the Secret, and combined always carries the template store it needs.
policyw="$(obj Deployment moca-control-plane | jq -r '.spec.template.spec.volumes[] | select(.name == "credentials") | .projected.sources[] | select(.secret.name == "moca-policy-writer") | "\(.secret.optional)/\([(.secret.items // [])[] | .key] | join(","))"')"
[[ "$policyw" == true/SH_POLICY_TOKEN ]] || fail "the control plane has no optional moca-policy-writer source (SH_POLICY_TOKEN), got '$policyw'"
# The two profiles' control planes carry the same credential sources the sandbox side reads: the
# combined list restates the template-store component's, so a source added to ocp-sbx must be
# added here too (#938: the installer token and moca-oidc were missed).
sbx_src() { # sbx_src JSON -> the credentials volume's secret sources, one "name/optional/key,..." per line
  jq -r '.[] | select(.kind == "Deployment" and .metadata.name == "moca-control-plane") | .spec.template.spec.volumes[] | select(.name == "credentials") | .projected.sources[] | select(.secret) | "\(.secret.name)/\(.secret.optional // false)/\([(.secret.items // [])[] | .key] | join(","))"' "$1" | sort
}
kubectl kustomize "$ROOT/deploy/k8s/overlays/ocp-sbx" >"$TMPD/sbx.yaml"
KUBECONFIG=/dev/null kubectl label --local -f "$TMPD/sbx.yaml" sbx-render- -o json | jq -s . >"$TMPD/sbx.json"
while IFS=/ read -r name opt keys; do
  line="$(sbx_src "$JSON" | awk -F/ -v n="$name" '$1 == n')"
  [[ -n "$line" ]] || fail "ocp-sbx's control plane mounts Secret $name but the combined one does not"
  IFS=, read -ra want <<<"$keys"
  for k in ${want[@]+"${want[@]}"}; do
    [[ ",${line##*/}," == *",$k,"* ]] || fail "ocp-sbx mounts $name/$k but the combined control plane does not"
  done
  [[ "$(cut -d/ -f2 <<<"$line")" == "$opt" ]] || fail "Secret $name is optional=$opt on ocp-sbx but not on combined"
done < <(sbx_src "$TMPD/sbx.json")
[[ "$(env_of Deployment moca-control-plane control-plane SH_CREDENTIAL_STORE)" == file ]] || fail 'the harness credential store is not the file store'
[[ "$(q '[.[] | select(.kind == "Role" or .kind == "RoleBinding")] | length')" == 0 ]] || fail 'a Role over the namespace is rendered'
[[ "$(obj Deployment moca-control-plane | jq -r '.spec.template.spec.automountServiceAccountToken')" == false ]] || fail 'the control plane mounts a service account token'
[[ "$(obj Deployment moca-control-plane | jq -r '.spec.template.spec.containers[] | select(.name == "control-plane") | .env[]? | select(.name == "SH_SANDBOX_MAX_LIFETIME_SECONDS") | .valueFrom.configMapKeyRef | "\(.name)/\(.key)/\(.optional)"')" == sbx-settings/SH_SANDBOX_MAX_LIFETIME_SECONDS/true ]] ||
  fail 'the control plane does not read SH_SANDBOX_MAX_LIFETIME_SECONDS (optional) from sbx-settings'
for k in SH_WORKER_TOKENS SH_WORKER_TOKEN_TTL_SECONDS; do
  [[ "$(obj Deployment moca-control-plane | jq -r --arg k "$k" '.spec.template.spec.containers[] | select(.name == "control-plane") | .env[]? | select(.name == $k) | .valueFrom.configMapKeyRef | "\(.name)/\(.key)/\(.optional)"')" == "sbx-settings/$k/true" ]] ||
    fail "the control plane does not read $k (optional) from sbx-settings"
done
pass 'puts the control plane on the combined profile, with both profiles'"'"' settings and credentials, files only: no Role, no API token'

[[ "$(env_of Deployment sandbox-relay sandbox-relay MOCA_RELAY_EXEC_TOKEN)" == '<ref>' ]] || fail 'the relay lost the harness exec token'
[[ "$(env_of Deployment sandbox-relay sandbox-relay SH_SANDBOX_TOKEN_PUBLIC_KEYS)" == '<ref>' ]] || fail 'the relay has no sandbox keyset'
[[ "$(env_of Deployment moca-supervisor supervisor SH_RELAY_ADDR)" == sandbox-relay-exec.moca-sbx-combined.svc:9444 ]] || fail 'the supervisor does not reach the relay in this namespace'
[[ "$(obj Deployment sandbox-relay | jq -r '.spec.template.spec.containers[] | select(.name == "sandbox-relay") | .env[]? | select(.name == "SH_WORKER_TOKENS") | .valueFrom.configMapKeyRef | "\(.name)/\(.key)/\(.optional)"')" == sbx-settings/SH_WORKER_TOKENS/true ]] ||
  fail 'the relay does not read SH_WORKER_TOKENS (optional) from sbx-settings'
pass 'lets the relay take both Exec callers, and the supervisor reach it in the namespace'

echo 'all ocp-combined overlay tests passed'
