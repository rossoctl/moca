#!/usr/bin/env bash
# deploy/k8s/setup.sh -- bring up P6 on Kubernetes (docs/specs/2026-10-02-p6-on-kubernetes-slice1-design.md §4).
#
#   deploy/k8s/setup.sh --target kind|kind-ci|ocp|ocp-single [--profile harness|combined|sandbox]
#                       [--image IMG] [--sandbox-image IMG]
#                       [--build|--skip-build] [--tls-cert FILE --tls-key FILE]
#                       [--relay-tls-cert FILE --relay-tls-key FILE] [--tls-secret NAME]
#                       [--delete-workload-sandboxes]
#
# Environment: KIND_CLUSTER (kind only: the cluster name, default moca), SH_GITHUB_CLIENT_ID,
# SH_ADMIN_SUBJECTS, SH_ALLOW_OPERATOR_FALLBACK (default false), SH_IDENTITY_PROVIDER (github, the
# default, or oidc; with oidc: SH_OIDC_ISSUER, SH_OIDC_CLIENT_ID, SH_OIDC_REDIRECT_URI and optional
# SH_OIDC_SCOPE and SH_OIDC_MAX_PENDING_PER_SOURCE (live login starts per client address; empty
# means the control plane's default, 20; 0 is off) are written to moca-settings, and the client
# secret must already sit in a Secret
# named moca-oidc, key SH_OIDC_CLIENT_SECRET -- setup.sh never touches it; see
# docs/operate/harness/oidc-login.md),
# SH_SANDBOX_COUNT (default 2, at most 4 digits; 0 runs no container sandboxes), SH_WAIT_SECONDS
# (default 120), SH_P4_SANDBOX_IDS (ocp only: comma-separated IDs of P4 microVM hosts outside the cluster, each
# attaching to the relay over TLS; with SH_SANDBOX_COUNT>0 too, the stack is tiered
# (SH_SANDBOX_DEFAULT_TIER, default container; spec P6.3 §7)), SH_SANDBOX_DEFAULT_TIER (container or
# microvm: the tier a session gets when it names none, on a tiered stack), SH_SINGLE_NAMESPACE
# (ocp-single only: the one namespace everything lands in; default moca-single, must already exist),
# SH_ROUTE_DOMAIN (ocp-single only: opt in to Routes -- the public DNS domain whose hosts
# moca.<domain> and moca-control-plane.<domain> are the Route hostnames; see docs/operate/harness/kubernetes-openshift.md#routes-sh_route_domain),
# SH_SANDBOX_EGRESS_EXCEPT (every target: comma-separated IPv4 CIDRs the sandbox's internet egress
# rule excepts on top of the private, CGNAT and link-local ranges -- e.g. a publicly routable node
# network; docs/operate/harness/kubernetes.md#isolation, #446), SH_API_TOKEN_TTL_SECONDS and SH_SESSION_TOKEN_TTL_SECONDS (the
# control plane's token lifetimes, whole seconds; empty means its defaults, 900 and 300; #432),
# SH_MODEL_CATALOG_HOSTS (every target: comma-separated bare hostnames the control plane's model
# catalog may contact besides api.anthropic.com and the default inference endpoint; empty, the
# default, allows only those; a URL, port or path is refused -- the control plane would refuse to
# boot on it), SH_PUBLIC_HARNESS_URL (port-forward-reached targets only: override the default
# http://127.0.0.1:8080 when 8080 conflicts on the host; the URL's port is also the printed
# port-forward's local port), SH_WORKLOAD_SANDBOXES=1 (kind, kind-ci and ocp: run moca-provisioner,
# so a workload created with `sandboxes` gets sandboxes of its own; workload sandboxes spec §4; off
# when unset or empty. Turning it off is refused while a workload's sandboxes exist -- delete those
# workloads first, or pass --delete-workload-sandboxes to delete their StatefulSets, Services,
# Secrets and PVCs with it), SH_WORKLOAD_STORAGE_CLASSES (with SH_WORKLOAD_SANDBOXES=1: the
# StorageClasses a mounted workload's PVC may use, comma-separated <class>:rwo or <class>:rwx -- rwx
# only for a class that supports ReadWriteMany; empty, the default, allows the cluster's default
# class as rwo; workload sandboxes spec §5.4, §6.3), SH_ASYNC_DRAIN=1 (every target: each P6 worker
# also drains the async leaf queue, so turns submitted with POST /v1/turns run; off when unset or
# empty; async fan-out spec §9.2), LEAF_RESULT_TTL_SECONDS (every target: how long a leaf result is
# kept, whole seconds; empty means the default, 604800 (7 days) -- read by BOTH the control plane and the
# supervisor from this one key, so the async turn record and the result it describes expire
# together), SH_TRUSTED_PROXY_HOPS (every target: how many proxies in front of the control plane
# append to X-Forwarded-For; empty means 1, the Route's router, whose Routes pin append; 0 keys
# every client by the socket peer; #716), SH_WORKSPACE_IDLE (every target: how long a container
# sandbox keeps a session's workspace after its last command, as hours, minutes and seconds in that
# order, e.g. 8h or 1h30m; empty means 8h, as deploy/microvm writes; also mirrored to ConfigMap
# moca-sandbox-settings in the sandbox namespace, and a change restarts the sandbox pods; #338),
# SH_RELAY_RELEASE_CONTROL=1 (kind, kind-ci and ocp: the relay's control listener, through which
# the control plane releases a deleted session's workspace on its worker at once instead of leaving
# it to the worker's idle reclaim; its release-only bearer, MOCA_RELAY_RELEASE_TOKEN, is generated
# once into a Secret of its own, moca-relay-release, and its digest rolls the relay and the control
# plane when it changes; off when unset or empty, and then the relay, its Services and
# NetworkPolicies render as before, though the control plane's credentials volume names
# moca-relay-release as an optional source whatever the switch (a one-time change that rolls the
# control plane with the release that brings it);
# turning it off leaves the Secret, the sandbox-relay-control Service and its two NetworkPolicies,
# inert, in place; #338),
# SH_CREDENTIAL_STORE (ocp-single only: kubernetes, the default, keeps one Secret per subject; file
# keeps each subject's credentials as a file on a PVC, overlays/ocp-single/file-credentials -- no
# kubectl fork per read and no Secret quota slot per subject (#854, #1098); empty means kubernetes.
# A switch does not move stored credentials: users store them again, and the other store's Secrets
# or PVC are left in place, so switching back finds them),
# SH_REDIS_IMAGE (every target, not sticky: repository[:tag]@sha256:<digest>, the image Redis runs
# instead of the base's Valkey 9. A namespace whose redis StatefulSet runs another image is refused
# without it, because Valkey 9 cannot read the RDB format 12 Redis 7.4 writes and redis-0 would
# crash-loop; set it to the running image, or delete the StatefulSet and its PVC to start empty),
# SH_SOURCE_ONLY=1 (define the functions and stop, for tests).
#
# Idempotent: a re-run converges and never rotates a secret. Inputs are sticky: a re-run keeps every
# setting, --image, --sandbox-image (ocp), SH_SANDBOX_COUNT, SH_P4_SANDBOX_IDS,
# SH_SANDBOX_DEFAULT_TIER (not kind), SH_SANDBOX_EGRESS_EXCEPT, SH_MODEL_CATALOG_HOSTS,
# SH_WORKLOAD_SANDBOXES, SH_WORKLOAD_STORAGE_CLASSES, SH_ASYNC_DRAIN, LEAF_RESULT_TTL_SECONDS,
# SH_RELAY_RELEASE_CONTROL and, on ocp-single, SH_ROUTE_DOMAIN, SH_CREDENTIAL_STORE and
# --tls-secret it is not given; an
# explicitly empty variable (SH_ADMIN_SUBJECTS=) clears it. No secret value is ever put on
# a command line -- values travel through pipes and through the environment of the one jq that
# writes each Secret.
set -euo pipefail

K8S_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$K8S_DIR/../.." && pwd)"
# KIND_CLUSTER names the kind cluster (default moca). skills/moca-delegate-task/demo/setup.sh sources
# this script (SH_SOURCE_ONLY=1) and sets KIND_CLUSTER and KIND_CONTEXT before calling main, so keep
# both read at run time, not parse time.
KIND_CLUSTER="${KIND_CLUSTER:-moca}"
KIND_CONTEXT="kind-$KIND_CLUSTER"
MIN_KIND_VERSION=0.24.0
NS=moca
SBX_NS=moca-sandbox
# The container sandboxes' SH_WORKSPACE_IDLE when none is given or stored (#338). The worker's own
# default is 30m (remote-worker/internal/exec/workspace.go), which resets a HITL session that waits
# longer than that for a person; deploy/microvm writes 8h for the same reason. A pod's /workspace
# here is its writable layer (or an emptyDir with no sizeLimit on ocp-single), on node disk that no
# quota bounds, so nothing gives a smaller value a reason: the idle sweep is the bound (docs/operate/harness/kubernetes.md#re-running-setupsh).
DEFAULT_WORKSPACE_IDLE=8h
LOCAL_HARNESS=dev.local/moca:local
LOCAL_SANDBOX=dev.local/moca-remote-worker:local

TARGET=''
IMAGE=''
SANDBOX_IMAGE=''
BUILD=auto
TLS_CERT=''
TLS_KEY=''
RELAY_TLS_CERT=''
RELAY_TLS_KEY=''
# The loaded images' IDs on kind (ensure_images), stamped on the pod templates by write_overlay.
HARNESS_IMAGE_ID=''
SANDBOX_IMAGE_ID=''
# P4 sandbox IDs (P6.2), space-separated once normalised; resolved against moca-setup in load_setup_inputs.
P4_IDS=''
P4_IDS_GIVEN=''
# SH_SANDBOX_DEFAULT_TIER was set (even to empty) -- set in parse_args, resolved in load_setup_inputs.
DEFAULT_TIER_GIVEN=''
# ADR-0045: how many test:N logins to serve. Resolved sticky in load_setup_inputs, which runs
# before ensure_secrets (the secret) and write_settings (the count).
TEST_USERS=0
# ocp-single's namespace (docs/operate/harness/kubernetes-openshift.md#install-in-one-namespace-ocp-single), validated in parse_args.
SINGLE_NS=''
# ocp-single's optional Routes (docs/operate/harness/kubernetes-openshift.md#routes-sh_route_domain): the public DNS domain when SH_ROUTE_DOMAIN opted in,
# empty when the stack is reached by port-forward. Validated in parse_args, resolved sticky in
# load_setup_inputs.
ROUTE_DOMAIN=''
# SH_SANDBOX_EGRESS_EXCEPT (#446), space-separated once normalised; resolved sticky in
# load_setup_inputs. EGRESS_EXCEPT_GIVEN: the variable was set (even to empty) -- set in parse_args.
EGRESS_EXCEPT=''
EGRESS_EXCEPT_GIVEN=''
# SH_SANDBOX_COUNT was given on this run (not read back from moca-setup) -- set in parse_args.
SANDBOX_COUNT_GIVEN=''
# --tls-secret: a preinstalled kubernetes.io/tls Secret to serve the supervisor's Route with,
# instead of --tls-cert or a generated self-signed one. ocp-single only, and only with Routes.
TLS_SECRET=''
# SH_WORKLOAD_SANDBOXES (spec §4): 1 runs moca-provisioner, '' does not. Sticky, resolved in
# load_setup_inputs; WORKLOAD_SANDBOXES_GIVEN: the variable was set (even to empty).
WORKLOAD_SANDBOXES=''
WORKLOAD_SANDBOXES_GIVEN=''
# SH_RELAY_RELEASE_CONTROL (#338): 1 lists base/relay-release-control, '' does not. Sticky, resolved
# in load_setup_inputs; RELEASE_CONTROL_GIVEN: the variable was set (even to empty).
# RELEASE_TOKEN_HASH: a digest of moca-relay-release's data, set by ensure_release_secret.
RELEASE_CONTROL=''
RELEASE_CONTROL_GIVEN=''
# SH_CREDENTIAL_STORE (ocp-single): '' (kubernetes) or file. Sticky, resolved in load_setup_inputs;
# CREDENTIAL_STORE_GIVEN: the variable was set (even to empty).
CREDENTIAL_STORE=''
CREDENTIAL_STORE_GIVEN=''
# SH_REDIS_IMAGE: the image Redis runs instead of the base's Valkey, digest-pinned; '' keeps Valkey.
REDIS_IMAGE=''
RELEASE_TOKEN_HASH=''
# --profile combined (combined control plane spec §3) and --profile sandbox: the two profiles that
# serve the sandbox service's routes, so `sbx` works against them -- combined serves the harness's
# session routes as well, sandbox serves only the sandbox service (SBX0 §4.1). ocp-single only, and
# both need Routes (SH_ROUTE_DOMAIN) because an sbx client reaches the exec path from outside the
# cluster. Ask serves_sbx rather than naming a profile. Sticky, resolved in load_setup_inputs;
# PROFILE_GIVEN: --profile was passed on this run.
PROFILE=''
PROFILE_GIVEN=''
# On a profile that serves sandboxes: the exec Route's host (moca-exec-<ns>.<SH_ROUTE_DOMAIN> --
# namespace-qualified, because an apps domain is shared and an unqualified host can already be
# claimed), the PEM of its
# certificate when that is self-signed (SH_SANDBOX_EXEC_CA, so an sbx client trusts it), and the
# sbx-settings ConfigMap as JSON, which joins the settings hash so a change rolls the pods.
SBX_EXEC_HOST=''
# What the relay reads at container start and cannot pick up later: the sandbox token keyset, an
# env var it loads once. Its digest joins SBX_RELAY_HASH, which write_overlay stamps on the relay's
# pod template, so rotating the signing key rolls the relay instead of leaving it verifying against
# a keyset the control plane no longer signs with.
SBX_TOKEN_KEYS_DIGEST=''
SBX_RELAY_HASH=''
# The id of the one worker the sbx-service component installs: the template's `worker`, the
# Deployment's literal SANDBOX_ID, and the field wait_sbx_attached looks for in the relay's
# presence hash. WORKER_RE (sandbox-config.ts) forbids dashes, hence the underscore.
SBX_WORKER_ID=sbx_default
SBX_EXEC_CA=''
SBX_SETTINGS_JSON=''
# SH_ALLOWED_SUBJECTS on a profile that serves sandboxes: who may use those routes besides admins (SBX0
# §4.2). Sticky, like every other input, so a re-run keeps the list.
ALLOWED_SUBJECTS=''
# SH_SANDBOX_TEST_USERS_ENROLLED: 'true' enrols test:1..SH_TEST_USERS for the sandbox routes, so
# `sbx login --test-user N` reaches a sandbox without each of N subjects being named in
# SH_ALLOWED_SUBJECTS (ADR-0045 range-checks test users rather than pre-minting them). Sticky.
# Spelled exactly 'true', as the control plane parses it: a typo must not enrol a thousand subjects.
SBX_TEST_USERS_ENROLLED=''
SBX_TEST_USERS_ENROLLED_GIVEN=''
# --delete-workload-sandboxes: turning SH_WORKLOAD_SANDBOXES off also deletes the workloads'
# sandboxes, instead of refusing while any exist.
DELETE_WORKLOAD_SANDBOXES=''
# The provisioner's egress to the Kubernetes API server (kube_api_egress), as a NetworkPolicy
# egress list in JSON; set only with SH_WORKLOAD_SANDBOXES=1.
KUBE_API_EGRESS=''
# SH_WORKLOAD_STORAGE_CLASSES as given or stored (sticky); WORKLOAD_CLASSES is what the stack gets,
# that or the cluster's default class as rwo (workload_storage_classes), and OTHER_CLASSES the
# cluster's other StorageClasses, which the quota holds at zero. Set only with SH_WORKLOAD_SANDBOXES=1.
WORKLOAD_CLASSES_GIVEN=''
WORKLOAD_CLASSES_INPUT=''
WORKLOAD_CLASSES=''
OTHER_CLASSES=''
# moca-provisioner's own Redis ACL user (#626; workload sandboxes spec §6.2, §9), after its
# password: the orphan sweep's one command, GET, on workload records only, and no Pub/Sub channel.
# The deployment's other callers keep the default user (requirepass); this one cannot write
# sh:sandbox:records or any other key. node-redis's connect needs nothing more: its HELLO ... AUTH
# is checked against the connection's user before it authenticates, and the CLIENT SETINFO it
# sends after is allowed to fail. packages/provisioner/test/sweep.test.ts reads this line and
# holds a real Valkey to it.
REDIS_PROVISIONER_ACL='~sh:wl:* resetchannels +get'
# sha256 of that user's redis.conf line, with SH_WORKLOAD_SANDBOXES=1 (ensure_redis_secret):
# write_overlay stamps it on Redis's pod template, because Redis reads redis.conf only at start, so
# adding, changing or dropping the user must roll it.
REDIS_ACL_HASH=''

# The profile that serves the sandbox service: `combined`, beside the harness's own routes.
# Everything the sandbox half needs -- the exec certificate, the relay's keyset, sbx-settings, the
# component -- is conditioned on this predicate rather than spelled out at each site.
#
# Note what no profile changes: a control plane always needs an identity provider to boot
# (configFromEnv -> required SH_GITHUB_CLIENT_ID, or SH_OIDC_ISSUER under
# SH_IDENTITY_PROVIDER=oidc). Test users are an extra login path beside one (ADR-0045), never a
# replacement -- a stack with test users and no provider crash-loops instead of serving them,
# measured on a real cluster.
serves_sbx() { [[ "$PROFILE" == combined || "$PROFILE" == sandbox ]]; }

# The profile the stack was LAST deployed with (moca-setup, read in load_setup_inputs), so the
# sandbox half can be cleaned up when it is turned off -- and, just as important, so a harness stack
# that never had it issues no deletes at all: a plain harness run must make exactly the API calls it
# made before this feature existed.
WAS_PROFILE=''
served_sbx_before() { [[ "$WAS_PROFILE" == combined || "$WAS_PROFILE" == sandbox ]]; }

log() { printf '==> %s\n' "$*" >&2; }
die() {
  printf 'setup.sh: %s\n' "$*" >&2
  exit 1
}
# subshell_ok, on the line after a ( ... ) whose failure must abort the run: GNU bash 3.2 does not
# exit under set -e when a subshell fails (bash 4+ and macOS's /bin/bash 3.2 do), so without this a
# failed apply inside one is ignored and the run goes on to report success. Not `( ... ) || exit`:
# a subshell on the left of || runs with set -e off, so it would no longer stop at its first failure.
subshell_ok() {
  local status=$?
  [[ "$status" -eq 0 ]] || exit "$status"
}
usage() { awk 'NR > 1 && /^set -euo/ { exit } NR > 1' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

# need_value FLAG ARGC [VALUE]: die unless FLAG was given a non-empty value. `shift 2` with one
# argument left fails without a word, and under set -e that is a silent exit.
need_value() { [[ "$2" -ge 2 && -n "${3-}" ]] || die "$1 needs a value"; }

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
    --target) need_value "$1" $# "${2-}"; TARGET="$2"; shift 2 ;;
    --profile) need_value "$1" $# "${2-}"; PROFILE="$2"; PROFILE_GIVEN=x; shift 2 ;;
    --image) need_value "$1" $# "${2-}"; IMAGE="$2"; shift 2 ;;
    --sandbox-image) need_value "$1" $# "${2-}"; SANDBOX_IMAGE="$2"; shift 2 ;;
    --build) BUILD=always; shift ;;
    --skip-build) BUILD=never; shift ;;
    --tls-cert) need_value "$1" $# "${2-}"; TLS_CERT="$2"; shift 2 ;;
    --tls-key) need_value "$1" $# "${2-}"; TLS_KEY="$2"; shift 2 ;;
    --relay-tls-cert) need_value "$1" $# "${2-}"; RELAY_TLS_CERT="$2"; shift 2 ;;
    --relay-tls-key) need_value "$1" $# "${2-}"; RELAY_TLS_KEY="$2"; shift 2 ;;
    --tls-secret) need_value "$1" $# "${2-}"; TLS_SECRET="$2"; shift 2 ;;
    --delete-workload-sandboxes) DELETE_WORKLOAD_SANDBOXES=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
    esac
  done
  case "$TARGET" in
  kind | kind-ci | ocp | ocp-single) ;;
  '') die '--target is required: kind, kind-ci, ocp or ocp-single' ;;
  *) die "unknown --target '$TARGET': kind, kind-ci, ocp or ocp-single" ;;
  esac
  if [[ -n "$TLS_CERT$TLS_KEY" ]]; then
    [[ "$TARGET" == ocp || "$TARGET" == ocp-single ]] || die '--tls-cert/--tls-key apply to --target ocp or ocp-single only'
    [[ -n "$TLS_CERT" && -n "$TLS_KEY" ]] || die '--tls-cert and --tls-key go together'
    [[ -r "$TLS_CERT" && -r "$TLS_KEY" ]] || die "cannot read $TLS_CERT or $TLS_KEY"
    # Not also coupled to SH_ROUTE_DOMAIN here: the domain may be the earlier run's sticky value,
    # resolved in load_setup_inputs long after parse_args. ensure_tls refuses the combination,
    # the same deferral --tls-secret's validation documents.
  fi
  if [[ -n "$TLS_CERT$TLS_KEY" && -n "$TLS_SECRET" ]]; then
    die '--tls-cert/--tls-key and --tls-secret are two certificate sources; pass one'
  fi
  if [[ -n "$RELAY_TLS_CERT$RELAY_TLS_KEY" ]]; then
    [[ "$TARGET" == ocp ]] || die '--relay-tls-cert/--relay-tls-key apply to --target ocp only'
    [[ -n "$RELAY_TLS_CERT" && -n "$RELAY_TLS_KEY" ]] || die '--relay-tls-cert and --relay-tls-key go together'
    [[ -r "$RELAY_TLS_CERT" && -r "$RELAY_TLS_KEY" ]] || die "cannot read $RELAY_TLS_CERT or $RELAY_TLS_KEY"
  fi
  # Normalised and validated here, before anything touches a cluster. Unset means "the earlier run's
  # IDs" (load_setup_inputs); set-but-empty means none.
  P4_IDS_GIVEN="${SH_P4_SANDBOX_IDS+x}"
  # Same rule for the default tier: unset keeps the earlier run's, set-but-empty clears it. A GIVEN
  # value is checked here on every target, kind too, before anything touches a cluster (kind stores
  # none, but a typo should not pass silently); a stored one is checked in load_setup_inputs.
  DEFAULT_TIER_GIVEN="${SH_SANDBOX_DEFAULT_TIER+x}"
  case "${SH_SANDBOX_DEFAULT_TIER-}" in
  '' | container | microvm) ;;
  *) die "SH_SANDBOX_DEFAULT_TIER='$SH_SANDBOX_DEFAULT_TIER' must be container or microvm" ;;
  esac
  P4_IDS="$(normalize_p4_ids "${SH_P4_SANDBOX_IDS-}")"
  # The extra sandbox egress exceptions: same rule, unset keeps the earlier run's, set-but-empty
  # clears them. Validated here, so a malformed CIDR never reaches kustomize or the cluster.
  EGRESS_EXCEPT_GIVEN="${SH_SANDBOX_EGRESS_EXCEPT+x}"
  EGRESS_EXCEPT="$(normalize_egress_except "${SH_SANDBOX_EGRESS_EXCEPT-}")"
  [[ -z "$P4_IDS" ]] || [[ "$TARGET" == ocp ]] ||
    die "SH_P4_SANDBOX_IDS ($P4_IDS) needs --target ocp: a P4 host outside the cluster reaches the relay through an OpenShift Route, and $TARGET has none"
  if [[ -n "$TLS_SECRET" ]]; then
    [[ "$TARGET" == ocp-single ]] || die '--tls-secret applies to --target ocp-single only'
    # Not also coupled to SH_ROUTE_DOMAIN here: the domain may be the earlier run's sticky value,
    # resolved in load_setup_inputs long after parse_args. ensure_tls refuses the combination.
  fi  # ocp-single's optional Routes (docs/operate/harness/kubernetes-openshift.md#routes-sh_route_domain): validated here, before anything touches a cluster.
  # The domain cannot be read at cluster scope with namespace rights, so it is given, not found.
  if [[ "$TARGET" == ocp-single && -n "${SH_ROUTE_DOMAIN-}" ]]; then
    [[ "$SH_ROUTE_DOMAIN" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)+$ ]] ||
      die "SH_ROUTE_DOMAIN='$SH_ROUTE_DOMAIN' is not a DNS name (lowercase labels separated by dots)"
  fi
  # A domain on any other target is a mistake: those targets either have Routes by other means
  # (ocp, whose hosts the cluster's apps domain sets) or none at all (kind). Only the set-and-
  # nonempty case is refused; set-and-empty on ocp-single means "Routes off" (load_setup_inputs).
  if [[ -n "${SH_ROUTE_DOMAIN-}" && "$TARGET" != ocp-single ]]; then
    die "SH_ROUTE_DOMAIN ($SH_ROUTE_DOMAIN) needs --target ocp-single: it names the domain your namespace's Routes are served on (docs/operate/harness/kubernetes-openshift.md#routes-sh_route_domain)"
  fi
  # ocp-single's namespace: validated here, before anything touches a cluster. It must already
  # exist -- creating one needs cluster scope, which this target assumes you lack.
  if [[ "$TARGET" == ocp-single ]]; then
    SINGLE_NS="${SH_SINGLE_NAMESPACE:-moca-single}"
    [[ "$SINGLE_NS" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] ||
      die "SH_SINGLE_NAMESPACE='$SINGLE_NS' is not a namespace name (lowercase alphanumerics and '-', 1-63 chars)"
    [[ "$SINGLE_NS" != moca && "$SINGLE_NS" != moca-sandbox && "$SINGLE_NS" != moca-credentials ]] ||
      die "SH_SINGLE_NAMESPACE='$SINGLE_NS' collides with the base's namespace names; pick a dedicated one"
  fi
  # Validated here, before anything touches a cluster; an unset or empty count is resolved later,
  # from the earlier run's value (load_setup_inputs). At most 4 digits: $((10#...)) overflows
  # silently on a longer one, and could come out negative ("not 0", so tiered; negative replicas).
  SH_SANDBOX_COUNT="${SH_SANDBOX_COUNT:-}"
  # Whether the count came from THIS run, which only the profile-switch warning below needs: after
  # load_setup_inputs reads the stored value into the same variable, the two are indistinguishable.
  SANDBOX_COUNT_GIVEN="${SH_SANDBOX_COUNT:+x}"
  [[ -z "$SH_SANDBOX_COUNT" || "$SH_SANDBOX_COUNT" =~ ^[0-9]{1,4}$ ]] ||
    die "SH_SANDBOX_COUNT='$SH_SANDBOX_COUNT' must be a whole number of at most 4 digits (0 runs no container sandboxes)"
  # SH_PUBLIC_HARNESS_URL overrides the derived URL on port-forward-reached targets. Only the shape
  # is checked here (plain HTTP over a port-forward is byte-stream, so https/path are refused);
  # whether this stack has Routes (which make the override meaningless) is checked in
  # load_setup_inputs, after ROUTE_DOMAIN is resolved sticky.
  if [[ -n "${SH_PUBLIC_HARNESS_URL-}" ]]; then
    [[ "$SH_PUBLIC_HARNESS_URL" =~ ^http://[^/[:space:]]+:[0-9]{1,5}/?$ ]] ||
      die "SH_PUBLIC_HARNESS_URL='$SH_PUBLIC_HARNESS_URL' must be http://HOST:PORT (plain HTTP, no path; https and routed targets are not supported)"
    is_kind || [[ "$TARGET" == ocp-single ]] ||
      die "SH_PUBLIC_HARNESS_URL applies only to port-forward-reached stacks (kind, kind-ci, ocp-single); got --target $TARGET"
  fi
  # The async drain knob: 1 or empty, as SH_WORKLOAD_SANDBOXES is. The worker also reads `true` and
  # `yes` as on (leaf-drain-loop.ts truthy), but every example writes 1, and a value this refuses
  # that the worker would take costs an operator one re-run -- while `SH_ASYNC_DRAIN=ture` silently
  # leaving the queue undrained costs a debugging session.
  case "${SH_ASYNC_DRAIN-}" in
  '' | 1) ;;
  *) die "SH_ASYNC_DRAIN='$SH_ASYNC_DRAIN' must be 1 (every worker drains the async leaf queue) or empty (off)" ;;
  esac
  # The token lifetimes and the leaf-result TTL: validated here when given; a stored one is checked
  # in write_settings.
  local ttl
  for ttl in SH_API_TOKEN_TTL_SECONDS SH_SESSION_TOKEN_TTL_SECONDS LEAF_RESULT_TTL_SECONDS; do
    valid_ttl "${!ttl-}" || die "$ttl='${!ttl}' must be a whole number of seconds, 1 to 8 digits (empty: the default)"
  done
  # The catalog allow-list: validated here when given; a stored one is checked in write_settings.
  # The control plane refuses to BOOT on a URL, port or path (main.ts catalogHostsEnv), so a typo
  # must be refused here instead of crashlooping it after the apply.
  valid_catalog_hosts "${SH_MODEL_CATALOG_HOSTS-}" ||
    die "SH_MODEL_CATALOG_HOSTS='${SH_MODEL_CATALOG_HOSTS-}' must be comma-separated bare hostnames (no scheme, port or path), or empty"
  # The per-source login bound and the proxy hop count (#716): the control plane refuses to BOOT on
  # anything but a whole number, so a typo is refused here; a stored one is checked in write_settings.
  local count
  for count in SH_OIDC_MAX_PENDING_PER_SOURCE SH_TRUSTED_PROXY_HOPS; do
    valid_count "${!count-}" || die "$count='${!count}' must be a whole number, 0 to 6 digits (empty: the default)"
  done
  # The container sandboxes' idle reclaim (#338): the worker refuses to BOOT on anything but a
  # positive Go duration, so a typo is refused here; a stored one is checked in write_settings.
  valid_workspace_idle "${SH_WORKSPACE_IDLE-}" ||
    die "SH_WORKSPACE_IDLE='${SH_WORKSPACE_IDLE}' must be a positive duration in hours, minutes and seconds, in that order, e.g. 8h or 1h30m (empty: the default, $DEFAULT_WORKSPACE_IDLE)"
  case "$PROFILE" in
  '' | harness | combined | sandbox) ;;
  *) die "unknown --profile '$PROFILE': harness (the default), combined or sandbox" ;;
  esac
  SBX_TEST_USERS_ENROLLED_GIVEN="${SH_SANDBOX_TEST_USERS_ENROLLED+x}"
  case "${SH_SANDBOX_TEST_USERS_ENROLLED-}" in
  '' | true) SBX_TEST_USERS_ENROLLED="${SH_SANDBOX_TEST_USERS_ENROLLED-}" ;;
  *) die "SH_SANDBOX_TEST_USERS_ENROLLED='$SH_SANDBOX_TEST_USERS_ENROLLED' must be the word true (on) or empty (off), spelled exactly as the control plane reads it" ;;
  esac
  # ocp-single only, for now: the sandbox routes need a worker whose id a template can name, and
  # this adds exactly one, in the one namespace. On --target ocp the sandboxes live in their own
  # namespace and the component's objects would land in the wrong one.
  { ! serves_sbx || [[ "$TARGET" == ocp-single ]]; } ||
    die "--profile $PROFILE needs --target ocp-single (got ${TARGET:-none}): it adds the sandbox service to a single-namespace stack"
  # SH_ROUTE_PROFILE is the control plane's own variable name, so an operator may reasonably export
  # it and expect this script to read it. It does not: the profile shapes which manifests are
  # rendered, so it is an argument. Refuse rather than ignore -- a silently dropped export would
  # look like a stack that simply did not come up as a combined one.
  [[ -z "${SH_ROUTE_PROFILE-}" ]] ||
    die "SH_ROUTE_PROFILE is not read here: pass --profile ${SH_ROUTE_PROFILE} instead (it selects the manifests, not just the pod's environment)"
  WORKLOAD_SANDBOXES_GIVEN="${SH_WORKLOAD_SANDBOXES+x}"
  case "${SH_WORKLOAD_SANDBOXES-}" in
  '' | 1) WORKLOAD_SANDBOXES="${SH_WORKLOAD_SANDBOXES-}" ;;
  *) die "SH_WORKLOAD_SANDBOXES='$SH_WORKLOAD_SANDBOXES' must be 1 (on) or empty (off)" ;;
  esac
  WORKLOAD_CLASSES_GIVEN="${SH_WORKLOAD_STORAGE_CLASSES+x}"
  WORKLOAD_CLASSES_INPUT="$(normalize_storage_classes "${SH_WORKLOAD_STORAGE_CLASSES-}")"
  # ocp-single puts the sandboxes in the namespace with everything else, so a workload's pods would
  # share it with the supervisor's Secrets: the provisioner's isolation needs the sandbox namespace.
  [[ "$WORKLOAD_SANDBOXES" != 1 || "$TARGET" != ocp-single ]] ||
    die 'SH_WORKLOAD_SANDBOXES=1 needs a separate sandbox namespace: use --target kind, kind-ci or ocp'
  CREDENTIAL_STORE_GIVEN="${SH_CREDENTIAL_STORE+x}"
  case "${SH_CREDENTIAL_STORE-}" in
  '' | kubernetes) CREDENTIAL_STORE='' ;;
  file) CREDENTIAL_STORE='file' ;;
  *) die "SH_CREDENTIAL_STORE='$SH_CREDENTIAL_STORE' must be kubernetes or file (or empty: kubernetes)" ;;
  esac
  # kind and ocp have the base's dedicated credentials namespace and no Secret quota to run out of.
  [[ "$CREDENTIAL_STORE" != file || "$TARGET" == ocp-single ]] ||
    die "SH_CREDENTIAL_STORE=file needs --target ocp-single (got $TARGET)"
  REDIS_IMAGE="${SH_REDIS_IMAGE-}"
  [[ -z "$REDIS_IMAGE" || "$REDIS_IMAGE" =~ ^[^[:space:]@]+@sha256:[0-9a-f]{64}$ ]] ||
    die 'SH_REDIS_IMAGE must be pinned by digest: repository[:tag]@sha256:<64 hex>'
  RELEASE_CONTROL_GIVEN="${SH_RELAY_RELEASE_CONTROL+x}"
  case "${SH_RELAY_RELEASE_CONTROL-}" in
  '' | 1) RELEASE_CONTROL="${SH_RELAY_RELEASE_CONTROL-}" ;;
  *) die "SH_RELAY_RELEASE_CONTROL='$SH_RELAY_RELEASE_CONTROL' must be 1 (on) or empty (off)" ;;
  esac
  # The component's objects name the base namespace, which ocp-single renames beneath the generated
  # overlay, out of the component's reach.
  [[ "$RELEASE_CONTROL" != 1 || "$TARGET" != ocp-single ]] ||
    die 'SH_RELAY_RELEASE_CONTROL=1 is not supported on --target ocp-single: use --target kind, kind-ci or ocp'
  SH_WAIT_SECONDS="${SH_WAIT_SECONDS:-120}"
}

# valid_ttl VALUE: empty (the control plane's default) or a positive whole number of seconds. At
# most 8 digits (over three years): the control plane silently takes its default for anything it
# cannot read as a positive number, so a typo must be refused here instead.
valid_ttl() { [[ -z "$1" || "$1" =~ ^[1-9][0-9]{0,7}$ ]]; }

# valid_count VALUE: empty (the default) or a whole number, 0 included, at most 6 digits. Mirrors
# main.ts countEnv, which refuses to boot on anything else.
valid_count() { [[ -z "$1" || "$1" =~ ^(0|[1-9][0-9]{0,5})$ ]]; }

# valid_workspace_idle VALUE: empty (the default) or a positive duration of whole hours, minutes and
# seconds, each at most once and in that order: 8h, 90m, 1h30m. The container worker reads it with
# Go's time.ParseDuration and refuses to boot on an error or a value <= 0 (cmd/worker/main.go
# workspaceRunner), so `30` (no unit), `-1m` and `0h` are refused here. Stricter than Go, and safe:
# no sign, fraction or sub-second unit, which a workspace lifetime has no use for, and at most 6
# digits per unit, so the sum stays far below Go's ~2,562,047h limit.
valid_workspace_idle() {
  [[ -z "$1" ]] && return 0
  [[ "$1" =~ ^([0-9]{1,6}h)?([0-9]{1,6}m)?([0-9]{1,6}s)?$ && "$1" =~ [1-9] ]]
}

# valid_catalog_hosts VALUE: empty (the control plane's default, no extra hosts) or comma-separated
# bare hostnames. Mirrors main.ts catalogHostsEnv, which trims, lower-cases and skips empty entries
# but refuses a scheme, port, path or userinfo at BOOT; this keeps to [A-Za-z0-9.-] per entry,
# which covers every real hostname and none of what that check refuses -- and is stricter: no `_`
# and no trailing dot, both of which URL.parse would take. Stricter is safe: an operator told to
# use a bare hostname loses nothing real, while a value this passes but that check refuses
# crashloops the control plane after the apply.
valid_catalog_hosts() {
  local raw h
  local -a _vch_parts
  [[ -z "$1" ]] && return 0
  # read -r below reads only the first line, so a value with an embedded newline would validate as
  # that line here while catalogHostsEnv (split on ',' only, trims only the ends) refuses it at
  # boot. Reject it up front, for a given value and a stored one alike.
  [[ "$1" == *$'\n'* ]] && return 1
  IFS=',' read -r -a _vch_parts <<<"$1"
  for raw in "${_vch_parts[@]}"; do
    h="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    # Empty after trim: an entry the control plane itself skips (a,,b).
    [[ -z "$h" ]] && continue
    [[ "$h" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || return 1
  done
  return 0
}

is_kind() { [[ "$TARGET" == kind || "$TARGET" == kind-ci ]]; }

# ocp-single: every workload, Secret, Role and policy in ONE namespace (docs/operate/harness/kubernetes-openshift.md#install-in-one-namespace-ocp-single). Resolved in
# parse_args (SH_SINGLE_NAMESPACE validation) and applied here, after parse_args, so TARGET is
# known. SINGLE_NS is the validated value; NS and SBX_NS both collapse to it.
resolve_namespaces() {
  if [[ "$TARGET" == ocp-single ]]; then
    NS="$SINGLE_NS"
    SBX_NS="$SINGLE_NS"
  fi
}

# Every cluster call goes through here. On Kind it is pinned to the kind-moca context, never the
# ambient one: a Kind run must not apply a stack to whatever cluster the shell happens to point at.
kc() {
  if is_kind; then kubectl --context "$KIND_CONTEXT" "$@"; else kubectl "$@"; fi
}

# version_ge A B: A >= B, dotted numeric.
version_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" == "$2" ]]; }

preflight() {
  local need='kubectl openssl jq' missing='' c v
  if is_kind; then need="$need kind docker"; elif [[ "$TARGET" != ocp-single ]]; then need="$need oc"; fi
  # ocp-single runs kubectl only: no SCC grant and no Route reads, so oc is never needed.
  for c in $need; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || missing="$missing sha256sum|shasum"
  [[ -z "$missing" ]] || die "missing required commands:$missing"
  if is_kind; then
    # `|| true`: a grep that matches nothing would otherwise end the run here, under set -e and
    # pipefail, without a word.
    v="$(kind version | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    v="${v#v}"
    [[ -n "$v" ]] || die "could not read a version from \`kind version\` (got: $(kind version 2>&1 | head -1)); kind v$MIN_KIND_VERSION or newer is required"
    version_ge "$v" "$MIN_KIND_VERSION" ||
      die "kind v$MIN_KIND_VERSION or newer is required (found v$v): it is the first whose default CNI enforces NetworkPolicy, and this deployment's isolation IS NetworkPolicy"
  else
    if [[ "$TARGET" == ocp-single ]]; then
      # The tenant's kubeconfig IS the login; nothing reads cluster-scoped objects.
      log "target cluster: $(kubectl config current-context)"
    else
      oc whoami >/dev/null 2>&1 || die 'not logged in to OpenShift: run `oc login` first'
      log "target cluster: $(kubectl config current-context)"
    fi
  fi
}

ensure_kind_cluster() {
  if ! kind get clusters 2>/dev/null | grep -qx "$KIND_CLUSTER"; then
    log "creating kind cluster $KIND_CLUSTER"
    kind create cluster --name "$KIND_CLUSTER"
  fi
}

# local_image SOURCE_REF LOCAL_TAG DOCKERFILE: pull-else-build (setup-kind.sh's pattern), then load.
local_image() {
  local src="$1" tag="$2" dockerfile="$3"
  case "$BUILD" in
  never)
    log "--skip-build: assuming $tag is already loaded"
    return 0
    ;;
  always) docker build --load -t "$tag" -f "$dockerfile" "$REPO_ROOT" ;;
  auto)
    if docker pull "$src"; then
      docker tag "$src" "$tag"
    else
      log "could not pull $src; building $tag from this checkout"
      docker build --load -t "$tag" -f "$dockerfile" "$REPO_ROOT"
    fi
    ;;
  esac
  kind load docker-image "$tag" --name "$KIND_CLUSTER"
}

ensure_images() {
  is_kind || return 0
  ensure_kind_cluster
  local_image "${IMAGE:-ghcr.io/rossoctl/moca:latest}" "$LOCAL_HARNESS" "$REPO_ROOT/Dockerfile"
  local_image "${SANDBOX_IMAGE:-ghcr.io/rossoctl/moca-remote-worker:latest}" "$LOCAL_SANDBOX" "$REPO_ROOT/remote-worker/Dockerfile"
  # A rebuilt image keeps its `:local` tag, so the apply sees an unchanged pod template and rolls
  # nothing: the pods go on running the old image. write_overlay stamps these IDs on the templates so a
  # new image is a template change. Read on --skip-build too (an image built and loaded by hand); one
  # that is not in the local docker reads as '' -- stable across runs, so it rolls nothing.
  HARNESS_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$LOCAL_HARNESS" 2>/dev/null || true)"
  SANDBOX_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$LOCAL_SANDBOX" 2>/dev/null || true)"
}

# The harness image as the cluster runs it (for the one-shot key generator pod).
harness_ref() { if is_kind; then echo "$LOCAL_HARNESS"; else echo "${IMAGE:-ghcr.io/rossoctl/moca:latest}"; fi; }

# Namespaces alone first, so Secrets can land before any workload that mounts them.
ensure_namespaces() {
  if [[ "$TARGET" == ocp-single ]]; then
    # The one namespace must already exist: creating one needs cluster scope, which this target
    # assumes you lack. A readable GET is also the permission check for everything that follows.
    kc get namespace "$NS" >/dev/null 2>&1 ||
      die "namespace $NS does not exist (or is unreadable). --target ocp-single cannot create it: have the cluster's admin create it, then re-run"
  else
    kc apply -f "$K8S_DIR/base/namespaces.yaml" >/dev/null
  fi
}

# configmap_json NAME: the ConfigMap in $NS as JSON, or nothing when it does not exist. Any other
# API error fails, and the caller's assignment aborts the run (set -e, outside any conditional): an
# unreadable ConfigMap must never look like a missing one, or this run would reset every input the
# operator gave an earlier one. One command, like secret_json: a command substitution does not
# inherit set -e, so a failure inside a longer body here would be swallowed.
configmap_json() { kc get configmap "$1" -n "$NS" --ignore-not-found -o json; }

# cm_value JSON KEY: KEY's value from configmap_json's output (possibly empty), or nothing.
cm_value() { printf '%s' "$1" | jq -r --arg k "$2" '.data[$k] // empty'; }

# The live control plane Deployment, for the two steps that read the pre-0.8 hand patch
# (hand_patched_catalog_hosts, strip_catalog_hosts_env). One command, like configmap_json: a
# failed read must abort the run, never passing an unreadable Deployment off as a missing one.
deployment_json() { kc get deployment moca-control-plane -n "$NS" --ignore-not-found -o json; }

# normalize_p4_ids "a, b,," -> "a b": comma-separated; each entry trimmed, empty entries dropped. An
# ID must match the relay's token-directory rule (spec §2.1: the relay reads <dir>/<id>) and appear
# once -- two hosts with one ID would share a token and a workspace. DIR is reserved: the relay
# refuses it before any lookup, since SH_RELAY_TOKEN_DIR is its token-directory setting.
normalize_p4_ids() {
  [[ -n "$1" ]] || return 0
  [[ "$1" != *$'\n'* ]] || die "SH_P4_SANDBOX_IDS must be one line"
  local -a parts
  local id out=''
  IFS=',' read -ra parts <<<"$1"
  for id in ${parts[@]+"${parts[@]}"}; do
    id="${id#"${id%%[![:space:]]*}"}"
    id="${id%"${id##*[![:space:]]}"}"
    [[ -n "$id" ]] || continue
    [[ "$id" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] ||
      die "SH_P4_SANDBOX_IDS: '$id' must match ^[A-Za-z_][A-Za-z0-9_]*\$ (the relay looks its token up by this name)"
    [[ "$id" != DIR ]] ||
      die "SH_P4_SANDBOX_IDS: 'DIR' is reserved: SH_RELAY_TOKEN_DIR is the relay's token-directory setting, so the relay refuses that ID"
    case " $out " in *" $id "*) die "SH_P4_SANDBOX_IDS lists '$id' twice" ;; esac
    out="${out:+$out }$id"
  done
  printf '%s' "$out"
}

# The ranges the sandbox's internet egress rule always excepts (base/sandbox.yaml and
# overlays/ocp-single/patch-policies.yaml): RFC 1918, CGNAT, link-local.
BUILTIN_EGRESS_EXCEPT='10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16'

# normalize_egress_except "203.0.113.0/24, 198.51.100.7/32,," -> "203.0.113.0/24 198.51.100.7/32":
# comma-separated, each entry trimmed, empty entries dropped. Each must be an IPv4 CIDR in canonical
# form (no host bits set, no leading zeros) with a prefix of 1-32: the rule's cidr is 0.0.0.0/0, and
# an except entry must be a strict subset of it. A range listed twice, or one the rule already
# excepts, is refused rather than rendered twice.
normalize_egress_except() {
  [[ -n "$1" ]] || return 0
  [[ "$1" != *$'\n'* ]] || die "SH_SANDBOX_EGRESS_EXCEPT must be one line"
  local -a parts
  local c out='' o1 o2 o3 o4 len ip octet='(0|[1-9][0-9]{0,2})'
  IFS=',' read -ra parts <<<"$1"
  for c in ${parts[@]+"${parts[@]}"}; do
    c="${c#"${c%%[![:space:]]*}"}"
    c="${c%"${c##*[![:space:]]}"}"
    [[ -n "$c" ]] || continue
    [[ "$c" =~ ^$octet\.$octet\.$octet\.$octet/([1-9]|[12][0-9]|3[0-2])$ ]] ||
      die "SH_SANDBOX_EGRESS_EXCEPT: '$c' is not an IPv4 CIDR a.b.c.d/N with N 1-32"
    o1="${BASH_REMATCH[1]}" o2="${BASH_REMATCH[2]}" o3="${BASH_REMATCH[3]}" o4="${BASH_REMATCH[4]}" len="${BASH_REMATCH[5]}"
    ((o1 <= 255 && o2 <= 255 && o3 <= 255 && o4 <= 255)) ||
      die "SH_SANDBOX_EGRESS_EXCEPT: '$c' has an octet above 255"
    ip=$(((o1 << 24) | (o2 << 16) | (o3 << 8) | o4))
    ((len == 32 || (ip & ((1 << (32 - len)) - 1)) == 0)) ||
      die "SH_SANDBOX_EGRESS_EXCEPT: '$c' has host bits set; give the network address of the range"
    case " $BUILTIN_EGRESS_EXCEPT " in *" $c "*) die "SH_SANDBOX_EGRESS_EXCEPT: '$c' is always excepted already" ;; esac
    case " $out " in *" $c "*) die "SH_SANDBOX_EGRESS_EXCEPT lists '$c' twice" ;; esac
    out="${out:+$out }$c"
  done
  printf '%s' "$out"
}

# normalize_storage_classes " fast:rwo, nfs:rwx,," -> "fast:rwo nfs:rwx": SH_WORKLOAD_STORAGE_CLASSES,
# comma-separated, each entry trimmed, empty entries dropped. Each is a StorageClass name and rwo or
# rwx, as the provisioner parses MOCA_WORKLOAD_STORAGE_CLASSES (it refuses to boot on anything else).
normalize_storage_classes() {
  [[ -n "$1" ]] || return 0
  [[ "$1" != *$'\n'* ]] || die "SH_WORKLOAD_STORAGE_CLASSES must be one line"
  local -a parts
  local c out=''
  IFS=',' read -ra parts <<<"$1"
  for c in ${parts[@]+"${parts[@]}"}; do
    c="${c#"${c%%[![:space:]]*}"}"
    c="${c%"${c##*[![:space:]]}"}"
    [[ -n "$c" ]] || continue
    [[ "$c" =~ ^([a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?):(rwo|rwx)$ ]] ||
      die "SH_WORKLOAD_STORAGE_CLASSES: '$c' is not <class>:rwo or <class>:rwx"
    case " $out " in *" ${c%:*}:"*) die "SH_WORKLOAD_STORAGE_CLASSES lists '${c%:*}' twice" ;; esac
    out="${out:+$out }$c"
  done
  printf '%s' "$out"
}

# Sandbox tiers (P6.3, docs/specs/2026-10-04-p6-on-kubernetes-slice3-design.md §7): a stack with BOTH
# container sandboxes and P4 hosts is tiered -- each session stays in the tier it was created in.
# A single-tier stack stays untiered on purpose: a pre-P6.3 worker advertises no tier and a tiered
# supervisor would exclude it, so tiering it would only risk capacity.
derive_tiers() {
  TIERS='' DEFAULT_TIER=''
  [[ "$SH_SANDBOX_COUNT" != 0 && -n "$P4_IDS" ]] || return 0
  TIERS='container,microvm'
  DEFAULT_TIER="${STORED_DEFAULT_TIER:-container}"
  log "two sandbox tiers (container, microvm; default $DEFAULT_TIER): each session stays in its tier"
}

# --- Sticky inputs (moca-setup) -------------------------------------------------------------------
# A re-run is how an operator changes ONE input (docs/operate/harness/kubernetes.md#re-running-setupsh), so it must not reset the ones
# it is not given: without this, a rotation recipe that sets one variable rolled an OCP stack back to
# :latest, scaled the sandboxes back to 2 and the control plane to 0. --image, --sandbox-image,
# SH_SANDBOX_COUNT, SH_P4_SANDBOX_IDS and SH_SANDBOX_DEFAULT_TIER are kept in the non-secret ConfigMap
# moca-setup and reused when not given. Kind ignores the stored images: it always runs the locally
# loaded dev.local tags, and --image there only picks what to pull, so only the sandbox count is
# stored for it (and kind runs no P4 hosts, so it is never tiered and keeps no default tier).
load_setup_inputs() {
  local json stored settings
  json="$(configmap_json moca-setup)"
  # The count lives in moca-settings beside the other control-plane settings, so a re-run keeps it.
  settings="$(configmap_json moca-settings)"
  if [[ -n "${SH_TEST_USERS+x}" ]]; then TEST_USERS="${SH_TEST_USERS:-0}"; else TEST_USERS="$(cm_value "$settings" SH_TEST_USERS)"; fi
  TEST_USERS="${TEST_USERS:-0}"
  [[ "$TEST_USERS" =~ ^[0-9]+$ ]] || die "SH_TEST_USERS must be a whole number of users (got '$TEST_USERS')"
  # Base 10 explicitly, and stored normalised: `08` is not valid octal, so (( )) below would die
  # with a misleading "at most 1000", and `010` would be checked as 8 yet stored as `010`.
  TEST_USERS="$((10#$TEST_USERS))"
  ((TEST_USERS <= 1000)) || die "SH_TEST_USERS must be at most 1000 (got $TEST_USERS)"
  if ((TEST_USERS > 0)); then
    # ADR-0045: dev/test only. `--target ocp` is the shared-cluster target, where a stale export or
    # a sticky ConfigMap value would quietly keep a password-gated login path alive, so it needs an
    # explicit acknowledgement rather than a log line nobody reads. kind and ocp-single are
    # dev/test targets by definition and need none.
    if [[ "$TARGET" == ocp && "${SH_TEST_USERS_ACK-}" != 'i-know-this-is-not-for-production' ]]; then
      die "SH_TEST_USERS=$TEST_USERS on --target ocp: test users are a dev/test feature and this is the shared-cluster target. Re-run with SH_TEST_USERS_ACK=i-know-this-is-not-for-production to confirm, or SH_TEST_USERS= to turn them off"
    fi
    log "WARNING: SH_TEST_USERS=$TEST_USERS: test:1..test:$TEST_USERS can log in with the shared secret and no browser (dev/test only, ADR-0045)"
  fi
  if ! is_kind; then
    [[ -n "$IMAGE" ]] || IMAGE="$(cm_value "$json" IMAGE)"
    [[ -n "$SANDBOX_IMAGE" ]] || SANDBOX_IMAGE="$(cm_value "$json" SANDBOX_IMAGE)"
    [[ -n "$P4_IDS_GIVEN" ]] || {
      stored="$(cm_value "$json" SH_P4_SANDBOX_IDS)"
      P4_IDS="$(normalize_p4_ids "$stored")"
    }
    # Stored even while the stack has one tier (ocp-single always does), unused until it has two.
    # Validated here, before moca-setup is written below, so a refused value -- given or stored --
    # stores nothing.
    if [[ -n "$DEFAULT_TIER_GIVEN" ]]; then
      STORED_DEFAULT_TIER="$SH_SANDBOX_DEFAULT_TIER" # parse_args has validated it
    else
      STORED_DEFAULT_TIER="$(cm_value "$json" SH_SANDBOX_DEFAULT_TIER)"
      # A stored value names where it came from, and how to clear it, as the stored count's does.
      case "$STORED_DEFAULT_TIER" in
      '' | container | microvm) ;;
      *) die "ConfigMap moca-setup holds SH_SANDBOX_DEFAULT_TIER='$STORED_DEFAULT_TIER', which must be container or microvm: re-run with SH_SANDBOX_DEFAULT_TIER set to one of them, or set but empty (SH_SANDBOX_DEFAULT_TIER=) to clear it" ;;
      esac
    fi
  fi
  [[ -n "$SH_SANDBOX_COUNT" ]] || SH_SANDBOX_COUNT="$(cm_value "$json" SH_SANDBOX_COUNT)"
  # The default is 2 container sandboxes, EXCEPT on the sandbox-only profile: there the supervisor
  # is scaled to 0, so the shared pool has no harness to answer and two pods would sit Ready and
  # unreachable -- on the 2-core namespace this target is for, that is the difference between
  # fitting and not. An explicit SH_SANDBOX_COUNT still stands, and after the first run the stored
  # value is sticky like every other input, so this decides a first install only. PROFILE here is
  # the one given on THIS run (parse_args); a sticky sandbox stack already carries its stored 0.
  if [[ -z "$SH_SANDBOX_COUNT" ]]; then
    if [[ "$PROFILE" == sandbox ]]; then SH_SANDBOX_COUNT=0; else SH_SANDBOX_COUNT=2; fi
  fi
  [[ "$SH_SANDBOX_COUNT" =~ ^[0-9]{1,4}$ ]] ||
    die "moca-setup holds SH_SANDBOX_COUNT='$SH_SANDBOX_COUNT': re-run with SH_SANDBOX_COUNT set to a whole number of at most 4 digits"
  # Normalised once, so every later comparison may be a string one: 00 is 0 (no container
  # sandboxes, so untiered), and 08 is 8, not an octal error.
  SH_SANDBOX_COUNT=$((10#$SH_SANDBOX_COUNT))
  derive_tiers
  local data
  if is_kind; then
    data="$(jq -nc --arg n "$SH_SANDBOX_COUNT" '{SH_SANDBOX_COUNT: $n}')"
  else
    data="$(jq -nc --arg n "$SH_SANDBOX_COUNT" --arg i "$IMAGE" --arg s "$SANDBOX_IMAGE" --arg p "${P4_IDS// /,}" \
      --arg t "$STORED_DEFAULT_TIER" \
      '{SH_SANDBOX_COUNT: $n, IMAGE: $i, SANDBOX_IMAGE: $s, SH_P4_SANDBOX_IDS: $p, SH_SANDBOX_DEFAULT_TIER: $t}
        | with_entries(select(.value != ""))')"
  fi
  local was_workload_sandboxes
  was_workload_sandboxes="$(cm_value "$json" SH_WORKLOAD_SANDBOXES)"
  [[ -n "$WORKLOAD_SANDBOXES_GIVEN" ]] || WORKLOAD_SANDBOXES="$was_workload_sandboxes"
  [[ "$WORKLOAD_SANDBOXES" == '' || "$WORKLOAD_SANDBOXES" == 1 ]] ||
    die "moca-setup holds SH_WORKLOAD_SANDBOXES='$WORKLOAD_SANDBOXES': re-run with it set to 1 or empty"
  [[ "$WORKLOAD_SANDBOXES" != 1 || "$TARGET" != ocp-single ]] ||
    die 'moca-setup holds SH_WORKLOAD_SANDBOXES=1, which --target ocp-single cannot run: re-run with SH_WORKLOAD_SANDBOXES='
  # Before moca-setup records the change, so a refusal leaves the feature on and a re-run checks again.
  [[ "$was_workload_sandboxes" != 1 || "$WORKLOAD_SANDBOXES" == 1 ]] || disable_workload_sandboxes
  [[ "$WORKLOAD_SANDBOXES" != 1 ]] || kube_api_egress
  [[ -n "$WORKLOAD_CLASSES_GIVEN" ]] ||
    WORKLOAD_CLASSES_INPUT="$(normalize_storage_classes "$(cm_value "$json" SH_WORKLOAD_STORAGE_CLASSES)")"
  [[ "$WORKLOAD_SANDBOXES" != 1 ]] || workload_storage_classes
  data="$(jq -nc --argjson d "$data" --arg w "$WORKLOAD_SANDBOXES" --arg c "${WORKLOAD_CLASSES_INPUT// /,}" \
    '($d + {SH_WORKLOAD_SANDBOXES: $w, SH_WORKLOAD_STORAGE_CLASSES: $c}) | with_entries(select(.value != ""))')"
  # The relay's control listener (#338), sticky as the workload switch is; '' stores nothing.
  [[ -n "$RELEASE_CONTROL_GIVEN" ]] || RELEASE_CONTROL="$(cm_value "$json" SH_RELAY_RELEASE_CONTROL)"
  [[ "$RELEASE_CONTROL" == '' || "$RELEASE_CONTROL" == 1 ]] ||
    die "moca-setup holds SH_RELAY_RELEASE_CONTROL='$RELEASE_CONTROL': re-run with it set to 1 or empty"
  [[ "$RELEASE_CONTROL" != 1 || "$TARGET" != ocp-single ]] ||
    die 'moca-setup holds SH_RELAY_RELEASE_CONTROL=1, which --target ocp-single cannot run: re-run with SH_RELAY_RELEASE_CONTROL='
  data="$(jq -nc --argjson d "$data" --arg r "$RELEASE_CONTROL" \
    '($d + {SH_RELAY_RELEASE_CONTROL: $r}) | with_entries(select(.value != ""))')"
  # The credential store (ocp-single), sticky as the switches above; '' (kubernetes) stores nothing.
  local was_credential_store
  was_credential_store="$(cm_value "$json" SH_CREDENTIAL_STORE)"
  [[ -n "$CREDENTIAL_STORE_GIVEN" ]] || CREDENTIAL_STORE="$was_credential_store"
  [[ "$CREDENTIAL_STORE" == '' || "$CREDENTIAL_STORE" == file ]] ||
    die "moca-setup holds SH_CREDENTIAL_STORE='$CREDENTIAL_STORE': re-run with it set to kubernetes or file"
  [[ "$CREDENTIAL_STORE" != file || "$TARGET" == ocp-single ]] ||
    die "moca-setup holds SH_CREDENTIAL_STORE=file, which --target $TARGET cannot run: re-run with SH_CREDENTIAL_STORE="
  [[ "$was_credential_store" == "$CREDENTIAL_STORE" ]] ||
    log "WARNING: SH_CREDENTIAL_STORE changes to ${CREDENTIAL_STORE:-kubernetes}: credentials stored in the ${was_credential_store:-kubernetes} store are not moved -- users store them again (the old store is left in place, so switching back finds them)"
  data="$(jq -nc --argjson d "$data" --arg c "$CREDENTIAL_STORE" \
    '($d + {SH_CREDENTIAL_STORE: $c}) | with_entries(select(.value != ""))')"
  # The extra sandbox egress exceptions apply on every target, Kind too (#446).
  [[ -n "$EGRESS_EXCEPT_GIVEN" ]] || EGRESS_EXCEPT="$(normalize_egress_except "$(cm_value "$json" SH_SANDBOX_EGRESS_EXCEPT)")"
  data="$(jq -nc --argjson d "$data" --arg e "${EGRESS_EXCEPT// /,}" \
    '($d + {SH_SANDBOX_EGRESS_EXCEPT: $e}) | with_entries(select(.value != ""))')"
  # ocp-single adds its namespace, so a later smoke.sh finds it without being told
  # (smoke.sh reads this key to pick its own -n). SH_ROUTE_DOMAIN is sticky the same way as every
  # other input: unset keeps the earlier run's value (Routes stay on), set-and-empty turns them
  # off, a new value moves them.
  if [[ "$TARGET" == ocp-single ]]; then
    data="$(jq -nc --argjson d "$data" --arg ns "$NS" '$d + {SH_SINGLE_NAMESPACE: $ns}')"
    if [[ -n "${SH_ROUTE_DOMAIN+x}" ]]; then ROUTE_DOMAIN="$SH_ROUTE_DOMAIN"; else ROUTE_DOMAIN="$(cm_value "$json" SH_ROUTE_DOMAIN)"; fi
    [[ -z "$ROUTE_DOMAIN" || "$ROUTE_DOMAIN" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)+$ ]] ||
      die "moca-setup holds SH_ROUTE_DOMAIN='$ROUTE_DOMAIN': re-run with SH_ROUTE_DOMAIN set to a DNS name or empty (Routes off)"
    # Resolved here (not in parse_args) so a stored SH_ROUTE_DOMAIN also triggers the refusal.
    if [[ -n "${SH_PUBLIC_HARNESS_URL-}" && -n "$ROUTE_DOMAIN" ]]; then
      die "SH_PUBLIC_HARNESS_URL is meaningless when Routes are on (SH_ROUTE_DOMAIN='$ROUTE_DOMAIN'): the Route host is the harness URL. Unset SH_PUBLIC_HARNESS_URL, or set SH_ROUTE_DOMAIN='' to turn Routes off."
    fi
    data="$(jq -nc --argjson d "$data" --arg dom "$ROUTE_DOMAIN" '($d + {SH_ROUTE_DOMAIN: $dom}) | with_entries(select(.value != ""))')"
    # The profile is sticky like every other input: --profile unset keeps the stored one (a
    # combined stack stays combined across re-runs), --profile harness turns the sandbox service
    # off again. Resolved here, after ROUTE_DOMAIN, because combined needs Routes.
    WAS_PROFILE="$(cm_value "$json" SH_ROUTE_PROFILE)"
    [[ -n "$PROFILE_GIVEN" ]] || PROFILE="$WAS_PROFILE"
    case "$PROFILE" in
    '' | harness | combined | sandbox) ;;
    *) die "moca-setup holds SH_ROUTE_PROFILE='$PROFILE': re-run with --profile harness, combined or sandbox" ;;
    esac
    # overlays/ocp-single/sandbox deletes the store on purpose (SBX0 §4.1: that profile issues no
    # credentials), and the file-credentials component would put it back with a PVC and a Recreate
    # roll it has no use for. Here, after both are resolved, so a stored one of either refuses too.
    [[ "$CREDENTIAL_STORE" != file || "$PROFILE" != sandbox ]] ||
      die 'SH_CREDENTIAL_STORE=file does not apply to --profile sandbox: that profile issues no credentials and has no store. Re-run with SH_CREDENTIAL_STORE=, or with --profile harness or combined'
    # A profile SWITCH is the one case the pool count's default (above) cannot see: that default
    # decides a first install only, because a stored value wins -- so a stack installed as combined
    # re-runs as sandbox keeping its stored 2, two pool pods Ready and answering a supervisor this
    # profile holds at 0 replicas; and the reverse keeps a stored 0, leaving a combined stack with
    # no shared pool at all. The stored value is NOT changed here: it may be the operator's own
    # choice, and silently re-defaulting it on a switch would be the worse surprise of the two. So
    # say it, with the value, the profile's default and the consequence.
    # EFFECTIVE profiles, not a stored key: a stack installed without --profile stores no
    # SH_ROUTE_PROFILE at all (write_settings drops an empty value), so requiring a stored one would
    # stay silent on the likeliest migration of all -- an existing harness stack, stored
    # SH_SANDBOX_COUNT=2, re-run as --profile sandbox. A first install stays quiet because both
    # sides are then harness, and so does a sticky re-run, where PROFILE was just read from
    # WAS_PROFILE above.
    local was="${WAS_PROFILE:-harness}" now="${PROFILE:-harness}"
    if [[ "$now" != "$was" ]]; then
      # One consequence per direction, and only for a count that is actually WRONG on the new
      # profile -- not merely different from its default. A pool of 3 on combined is an operator's
      # own sizing and needs no warning; what does is a pool this profile cannot serve (any pool at
      # all on sandbox, whose supervisor is held at 0 replicas) or a stack left with no pool (a 0
      # carried onto a profile that serves sessions). A switch to harness gets the second one too:
      # it is the same wrong state, reached from --profile sandbox's stored 0.
      local want=2 consequence=''
      if [[ "$now" == sandbox ]]; then
        want=0
        ((SH_SANDBOX_COUNT == 0)) ||
          consequence="a pool of $SH_SANDBOX_COUNT sits Ready answering a supervisor this profile holds at 0 replicas"
      elif ((SH_SANDBOX_COUNT == 0)); then
        consequence="a pool of 0 leaves a --profile $now stack with no container sandboxes"
      fi
      if [[ -n "$consequence" ]]; then
        # "stored" only when it is: with SH_SANDBOX_COUNT given on this run, nothing is being kept,
        # and telling the operator the installer kept a value they just typed reads as an accusation
        # about state they did not set.
        local kept="keeps its stored SH_SANDBOX_COUNT=$SH_SANDBOX_COUNT"
        [[ -z "$SANDBOX_COUNT_GIVEN" ]] || kept="runs with the SH_SANDBOX_COUNT=$SH_SANDBOX_COUNT you passed"
        log "WARNING: --profile $now on a stack deployed as --profile $was $kept, not this profile's default of $want: $consequence. Re-run with SH_SANDBOX_COUNT=$want if that is not what you want."
      fi
    fi
    if serves_sbx; then
      # An sbx client reaches the exec path over its own Route, so there is no combined stack
      # without a domain to put it on. Refused before moca-setup records the profile.
      [[ -n "$ROUTE_DOMAIN" ]] ||
        die "--profile $PROFILE needs SH_ROUTE_DOMAIN: an sbx client reaches the sandbox exec path over its own Route (docs/operate/harness/kubernetes-options.md#moca-sandbox-in-the-same-namespace---profile)"
      # Namespace-qualified, as route_hosts does for --target ocp ("moca-$NS.$domain"): the apps
      # domain of a shared cluster is shared, so an unqualified host can be claimed by another
      # project already -- and the symptom is an obscure HostAlreadyClaimed in the Route's status
      # rather than a refusal here.
      SBX_EXEC_HOST="moca-exec-$NS.$ROUTE_DOMAIN"
      if [[ -n "${SH_ALLOWED_SUBJECTS+x}" ]]; then ALLOWED_SUBJECTS="$SH_ALLOWED_SUBJECTS"; else ALLOWED_SUBJECTS="$(cm_value "$json" SH_ALLOWED_SUBJECTS)"; fi
      # The control plane refuses to boot without it (SBX0 §4.2: a stack with no allow list would
      # admit every account that can log in), so refuse here, where the message can say what to
      # pass, instead of after the apply with a crash-looping pod.
      [[ -n "$ALLOWED_SUBJECTS" ]] ||
        die "--profile $PROFILE needs SH_ALLOWED_SUBJECTS: the subjects that may use the sandbox routes, e.g. SH_ALLOWED_SUBJECTS=github:1234 (admins always may; SH_SANDBOX_TEST_USERS_ENROLLED=true adds test:1..SH_TEST_USERS)"
      data="$(jq -nc --argjson d "$data" --arg a "$ALLOWED_SUBJECTS" '$d + {SH_ALLOWED_SUBJECTS: $a}')"
      [[ -n "$SBX_TEST_USERS_ENROLLED_GIVEN" ]] || SBX_TEST_USERS_ENROLLED="$(cm_value "$json" SH_SANDBOX_TEST_USERS_ENROLLED)"
      [[ -z "$SBX_TEST_USERS_ENROLLED" || "$SBX_TEST_USERS_ENROLLED" == true ]] ||
        die "moca-setup holds SH_SANDBOX_TEST_USERS_ENROLLED='$SBX_TEST_USERS_ENROLLED': re-run with it set to true or empty"
      if [[ "$SBX_TEST_USERS_ENROLLED" == true ]]; then
        # The control plane refuses this combination at boot (no test user could log in), so refuse
        # it here, where the message can name the setting to add.
        ((TEST_USERS > 0)) ||
          die 'SH_SANDBOX_TEST_USERS_ENROLLED=true needs SH_TEST_USERS: no test user could log in to use the sandboxes it enrols'
        log "WARNING: SH_SANDBOX_TEST_USERS_ENROLLED=true: test:1..test:$TEST_USERS may create and exec into sandboxes (dev/test only, ADR-0045)"
      fi
    fi
    data="$(jq -nc --argjson d "$data" --arg p "$PROFILE" --arg e "$SBX_TEST_USERS_ENROLLED" \
      '($d + {SH_ROUTE_PROFILE: $p, SH_SANDBOX_TEST_USERS_ENROLLED: $e}) | with_entries(select(.value != ""))')"
    # --tls-secret is sticky too: with Routes kept on (SH_ROUTE_DOMAIN unset), a re-run without
    # the flag must not fall back to a self-signed certificate over the operator's Secret.
    # --tls-cert/--tls-key, given on this run, replaces the source: the saved name is not loaded,
    # so it cannot silently beat the pair, and the key's absence from the ConfigMap below makes
    # the server-side apply drop it -- a later re-run with no certificate input cannot resurrect
    # it over what this run installed.
    if [[ -z "$TLS_SECRET" && -z "$TLS_CERT" && -n "$ROUTE_DOMAIN" ]]; then TLS_SECRET="$(cm_value "$json" SH_TLS_SECRET)"; fi
    # A certificate source with no Routes is refused HERE, before moca-setup is applied, so the
    # mistake is never recorded (and the Secret check below, which names the Secret, does not
    # mask it): a certificate nothing serves would leave the operator thinking theirs is in use.
    if [[ -n "$TLS_SECRET$TLS_CERT" && -z "$ROUTE_DOMAIN" ]]; then
      die '--tls-secret/--tls-cert need SH_ROUTE_DOMAIN: without it there is no Route to serve'
    fi
    # Before the ConfigMap apply, so a bad name is never recorded (a re-run cannot inherit the
    # mistake) -- even when the domain came from this same ConfigMap and Routes stay on.
    check_tls_secret
    if [[ -n "$TLS_SECRET" ]]; then
      data="$(jq -nc --argjson d "$data" --arg s "$TLS_SECRET" '$d + {SH_TLS_SECRET: $s}')"
    fi
  fi
  # PROFILE is final here (the block above resolves it for ocp-single; no other target has one), so
  # this is where a flag that only a sandbox-serving profile reads can be refused rather than
  # ignored. A harness profile has no sandbox routes to enrol anyone for, so the setting would do
  # nothing. The message names BOTH profiles that take it: this refusal is only reachable on
  # harness, so naming one of them would leave a reader thinking the other does not enrol.
  if [[ -n "$SBX_TEST_USERS_ENROLLED" ]] && ! serves_sbx; then
    die 'SH_SANDBOX_TEST_USERS_ENROLLED needs --profile combined or --profile sandbox: a harness stack has no sandbox routes to enrol test users for'
  fi
  jq -n --arg ns "$NS" --argjson data "$data" \
    '{apiVersion: "v1", kind: "ConfigMap", metadata: {name: "moca-setup", namespace: $ns}, data: $data}' |
    kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
}

# --- Secrets (spec §4.2) -----------------------------------------------------------------------
# Generated once and never rotated: an existing value is always kept; only a missing key is filled.

# secret_json NAME NS: the Secret as JSON, or nothing when it does not exist (the normal first-run
# case). Any other API error -- timeout, 5xx, RBAC denial, expired token -- fails, and the caller's
# assignment aborts the run: an unreadable Secret must never look like a missing one, or the next
# apply would rotate it (for SH_CREDENTIAL_KEK, losing every stored credential).
secret_json() { kc get secret "$1" -n "$2" --ignore-not-found -o json; }

# json_value JSON KEY: KEY's decoded value from secret_json's output, or nothing. The JSON reaches
# jq on stdin (printf is a builtin), never on argv.
json_value() { printf '%s' "$1" | jq -r --arg k "$2" '.data[$k] // empty' | base64 --decode; }

rand_hex() { openssl rand -hex 32; }

# apply_secret NAME NS KEY...: the values are $S_0, $S_1, ... in this call's environment (callers
# export them in a subshell). jq reads them from its environment, so no value reaches argv.
# Server-side apply writes no last-applied-configuration annotation, which would copy every value.
apply_secret() {
  local name="$1" ns="$2"
  shift 2
  jq -n --arg name "$name" --arg ns "$ns" \
    '{apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: {name: $name, namespace: $ns},
      stringData: ([$ARGS.positional | to_entries[] | {key: .value, value: env["S_\(.key)"]}] | from_entries)}' \
    --args "$@" | kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
}

ensure_relay_secrets() {
  local json relay exec_token
  json="$(secret_json moca-relay "$NS")"
  relay="$(json_value "$json" SH_RELAY_TOKEN)"
  exec_token="$(json_value "$json" MOCA_RELAY_EXEC_TOKEN)"
  [[ -n "$relay" ]] || { log 'generating SH_RELAY_TOKEN'; relay="$(rand_hex)"; }
  [[ -n "$exec_token" ]] || { log 'generating MOCA_RELAY_EXEC_TOKEN'; exec_token="$(rand_hex)"; }
  # The relay refuses to boot on equal tokens (MI1 §5 R5); say why here, before it crash-loops.
  [[ "$relay" != "$exec_token" ]] ||
    die 'moca-relay holds the same value for SH_RELAY_TOKEN and MOCA_RELAY_EXEC_TOKEN: delete the Secret and re-run'
  (
    export S_0="$relay" S_1="$exec_token"
    apply_secret moca-relay "$NS" SH_RELAY_TOKEN MOCA_RELAY_EXEC_TOKEN
  )
  subshell_ok
  # The only Secret any MOCA object references in the sandbox namespace: the attach token, nothing else.
  (
    export S_0="$relay"
    apply_secret moca-relay-attach "$SBX_NS" SH_RELAY_TOKEN
  )
  subshell_ok
}

# P4 hosts' attach tokens (spec §4.3): one key per P4 ID in moca-relay-sandbox-tokens, which the relay
# reads on every attach from its SH_RELAY_TOKEN_DIR mount (base/relay.yaml). Generated once and
# kept; a key whose ID is no longer listed is removed -- that is revocation. Removal uses an
# idempotent merge patch (nulling absent keys is a no-op), so it does not depend on whether the
# API server's server-side apply pruned the dropped stringData key itself. With no IDs the Secret
# stays, empty: the relay's mount of it is optional, but an emptied Secret revokes deterministically
# where a deleted one may not. Never in moca-sandbox: no P4 host runs there.
P4_TOKENS_SECRET=moca-relay-sandbox-tokens
ensure_p4_tokens() {
  [[ "$TARGET" == ocp ]] || return 0
  local json relay_json exec_token stale
  json="$(secret_json "$P4_TOKENS_SECRET" "$NS")"
  if [[ -n "$P4_IDS" ]]; then
    relay_json="$(secret_json moca-relay "$NS")"
    exec_token="$(json_value "$relay_json" MOCA_RELAY_EXEC_TOKEN)"
    (
      i=0
      for id in $P4_IDS; do
        tok="$(json_value "$json" "$id")"
        [[ -n "$tok" ]] || { log "generating the relay token for P4 sandbox $id"; tok="$(rand_hex)"; }
        # The relay refuses a directory token equal to the exec token (spec §2.2); never hand one out.
        while [[ "$tok" == "$exec_token" ]]; do
          log "the relay token for $id equals MOCA_RELAY_EXEC_TOKEN; regenerating it"
          tok="$(rand_hex)"
        done
        export "S_$i=$tok"
        i=$((i + 1))
      done
      # shellcheck disable=SC2086 # one argument per ID; IDs are validated identifiers
      apply_secret "$P4_TOKENS_SECRET" "$NS" $P4_IDS
    )
    subshell_ok
  fi
  [[ -n "$json" ]] || return 0
  stale="$(printf '%s' "$json" | jq -r --arg keep "$P4_IDS" \
    '($keep | split(" ")) as $k | .data // {} | keys[] | select(. as $x | ($k | index($x)) == null)')"
  [[ -n "$stale" ]] || return 0
  log "revoking the relay token of P4 sandbox(es) no longer listed: $(printf '%s' "$stale" | tr '\n' ' ')"
  kc patch secret "$P4_TOKENS_SECRET" -n "$NS" --type=merge \
    -p "$(printf '%s\n' "$stale" | jq -Rnc '{data: ([inputs | {key: ., value: null}] | from_entries)}')" >/dev/null
}

ensure_redis_secret() {
  local json pw ppw acl=''
  json="$(secret_json moca-redis "$NS")"
  pw="$(json_value "$json" REDIS_PASSWORD)"
  [[ -n "$pw" ]] || { log 'generating the Redis password'; pw="$(rand_hex)"; }
  # With workload sandboxes on, moca-provisioner gets a Redis user of its own (REDIS_PROVISIONER_ACL)
  # in a Secret of its own, moca-redis-provisioner, so it never holds the read-write password. Its
  # password is kept once made, like every other; redis.conf carries only its SHA-256 (#<hex>).
  # Off, redis.conf has no such user, and the Secret, if an earlier run made it, stays unreferenced,
  # as moca-provisioner's does.
  if [[ "$WORKLOAD_SANDBOXES" == 1 ]]; then
    json="$(secret_json moca-redis-provisioner "$NS")"
    ppw="$(json_value "$json" REDIS_PASSWORD)"
    json=''
    [[ -n "$ppw" ]] || { log "generating moca-provisioner's Redis password"; ppw="$(rand_hex)"; }
    acl="user moca-provisioner reset on #$(printf '%s' "$ppw" | sha256) $REDIS_PROVISIONER_ACL"
    REDIS_ACL_HASH="$(printf '%s' "$acl" | sha256)"
    (
      export S_0="$ppw" S_1="redis://moca-provisioner:$ppw@redis.$NS.svc:6379"
      apply_secret moca-redis-provisioner "$NS" REDIS_PASSWORD REDIS_URL
    )
    subshell_ok
  fi
  # URLs and config are re-derived from the passwords on every run, so they can never disagree.
  (
    export S_0="$pw" S_1="redis://:$pw@redis.$NS.svc:6379"
    S_2="$(printf 'requirepass %s\nappendonly yes\ndir /data\n' "$pw")"
    [[ -z "$acl" ]] || S_2="$S_2"$'\n'"$acl"
    export S_2
    apply_secret moca-redis "$NS" REDIS_PASSWORD REDIS_URL redis.conf
  )
  subshell_ok
}

# The control plane's key generator, run once in the harness image as a pod (no local Docker or
# Node needed). Pod Security in moca is restricted; on Kind the image (no USER) needs an explicit
# UID, while OpenShift's SCC assigns one.
genkeys() {
  local ref sc
  ref="$(harness_ref)"
  if is_kind; then
    sc='{"runAsNonRoot":true,"runAsUser":65532,"seccompProfile":{"type":"RuntimeDefault"}}'
  else
    sc='{"runAsNonRoot":true,"seccompProfile":{"type":"RuntimeDefault"}}'
  fi
  # A pod left behind by a crashed run would make `kc run` fail with AlreadyExists.
  kc delete pod moca-genkeys -n "$NS" --ignore-not-found --wait=true >/dev/null
  # An attach does not replay output written before it, and `kc run -i` attaches only after it sees
  # the pod Running: on a busy node that is late enough to lose every line (seen on a fresh kind
  # cluster). So the generator waits for stdin to close -- which happens only once the attach is up,
  # since kubectl forwards this </dev/null over it -- and only then writes. The timeout bounds the
  # wait if the attach never comes; kubectl's fallback then reads the lines from the pod's log.
  kc run moca-genkeys -n "$NS" --rm -i --quiet --restart=Never --image="$ref" \
    --overrides="$(jq -nc --arg ref "$ref" --argjson sc "$sc" '{spec: {automountServiceAccountToken: false,
      securityContext: $sc, containers: [{name: "moca-genkeys", image: $ref, imagePullPolicy: "IfNotPresent",
      stdin: true, stdinOnce: true, workingDir: "/app/packages/control-plane",
      command: ["sh", "-c", "timeout 60 cat >/dev/null; exec node --import tsx src/genkeys.ts"],
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: ["ALL"]}}}]}}')" </dev/null
}

GENKEYS_OUT=''
# generated_value KEY REGEX: KEY's value from GENKEYS_OUT if all of it matches REGEX (the regexes are
# deploy/compose/install.sh's); dies otherwise.
generated_value() {
  local v
  v="$(printf '%s\n' "$GENKEYS_OUT" | sed -n "s/^$1=//p" | tail -1)"
  printf '%s\n' "$v" | grep -Eq "^$2\$" || die "the key generator produced no usable $1 (image: $(harness_ref))"
  printf '%s' "$v"
}

ensure_mu1_secret() {
  local json priv pub kek xchg
  json="$(secret_json moca-mu1 "$NS")"
  priv="$(json_value "$json" SH_SESSION_TOKEN_PRIVATE_KEY)"
  pub="$(json_value "$json" SH_SESSION_TOKEN_PUBLIC_KEYS)"
  kek="$(json_value "$json" SH_CREDENTIAL_KEK)"
  xchg="$(json_value "$json" SH_EXCHANGE_TOKEN)"
  json=''
  if { [[ -n "$priv" ]] && [[ -z "$pub" ]]; } || { [[ -z "$priv" ]] && [[ -n "$pub" ]]; }; then
    die 'moca-mu1 holds half a signing keypair (SH_SESSION_TOKEN_PRIVATE_KEY without SH_SESSION_TOKEN_PUBLIC_KEYS, or the reverse): delete both keys and re-run to generate a matching pair'
  fi
  [[ -z "$priv" || -z "$kek" || -z "$xchg" ]] || return 0
  log 'generating the missing MU1 secrets (in the harness image)'
  GENKEYS_OUT="$(genkeys)" || die "could not run the key generator in $(harness_ref)"
  # Every value is extracted and checked BEFORE anything is written, so a garbled generator can
  # never leave half a set (deploy/compose/install.sh's rule).
  if [[ -z "$priv" ]]; then
    priv="$(generated_value SH_SESSION_TOKEN_PRIVATE_KEY '[A-Za-z0-9+/]+=*')"
    pub="$(generated_value SH_SESSION_TOKEN_PUBLIC_KEYS '[0-9a-f]{16}:[A-Za-z0-9+/]+=*')"
  fi
  [[ -n "$kek" ]] || kek="$(generated_value SH_CREDENTIAL_KEK '[A-Za-z0-9+/]{43}=')"
  [[ -n "$xchg" ]] || xchg="$(generated_value SH_EXCHANGE_TOKEN '[0-9a-f]{64}')"
  GENKEYS_OUT=''
  (
    export S_0="$priv" S_1="$pub" S_2="$kek" S_3="$xchg"
    apply_secret moca-mu1 "$NS" SH_SESSION_TOKEN_PRIVATE_KEY SH_SESSION_TOKEN_PUBLIC_KEYS SH_CREDENTIAL_KEK SH_EXCHANGE_TOKEN
  )
  subshell_ok
}

# ADR-0045: the test-user secret, in a Secret OF ITS OWN so control-plane.yaml can mark that source
# `optional`. It must EXIST only while test users are on: credentialValue returns "unset" only for
# ENOENT and throws on an empty file, so an empty value anywhere on this path crash-loops the
# control plane before identity.ts runs. Hence write when on, DELETE when off -- which is also what
# makes SH_TEST_USERS= (on -> off) leave no secret behind for testUserSecretFromEnv to refuse.
ensure_test_user_secret() {
  local json stored tsecret
  if ((TEST_USERS == 0)); then
    # Deleted, not emptied: absent is the only state the credential loader reads as unset.
    kc delete secret moca-test-users -n "$NS" --ignore-not-found >/dev/null
    TEST_USER_SECRET_DIGEST=''
    return 0
  fi
  json="$(secret_json moca-test-users "$NS")"
  stored="$(json_value "$json" SH_TEST_USER_SECRET)"
  json=''
  # Given wins, else keep what is stored (never rotated on a re-run), else generate.
  tsecret="${SH_TEST_USER_SECRET-$stored}"
  if [[ -z "$tsecret" ]]; then
    # 64 hex characters, well past the 16-character minimum identity.ts enforces.
    tsecret="$(openssl rand -hex 32)"
    [[ "$tsecret" =~ ^[0-9a-f]{64}$ ]] || die 'could not generate SH_TEST_USER_SECRET'
    log 'generated SH_TEST_USER_SECRET; read it with:'
    log "  kubectl -n $NS get secret moca-test-users -o jsonpath='{.data.SH_TEST_USER_SECRET}' | base64 -d"
  fi
  # A DIGEST, never the value: write_settings folds it into the pods' settings-hash so that
  # changing SH_TEST_USER_SECRET with the SAME user count still rolls the control plane. Without
  # it the Secret would be rewritten while the running pod kept the old value until something else
  # restarted it, and `--test-user` logins would fail against a secret the operator had just set.
  TEST_USER_SECRET_DIGEST="$(printf '%s' "$tsecret" | sha256)"
  [[ "$tsecret" == "$stored" ]] && return 0
  (
    export S_0="$tsecret"
    apply_secret moca-test-users "$NS" SH_TEST_USER_SECRET
  )
  subshell_ok
}

# moca-provisioner's Secret (spec §3.1, §4.1), only with SH_WORKLOAD_SANDBOXES=1: its Ed25519 attach
# key (MOCA_ATTACH_PRIVATE_KEY) and the public half the relay verifies with (MOCA_ATTACH_PUBLIC_KEYS),
# from the same key generator as moca-mu1's signing key -- an attach key is a different key of the
# same kind -- and the workers' service token. Kept once made, like every other Secret here; turning
# the feature off leaves it, unreferenced.
ensure_provisioner_secret() {
  [[ "$WORKLOAD_SANDBOXES" == 1 ]] || return 0
  local json priv pub svc
  json="$(secret_json moca-provisioner "$NS")"
  priv="$(json_value "$json" MOCA_ATTACH_PRIVATE_KEY)"
  pub="$(json_value "$json" MOCA_ATTACH_PUBLIC_KEYS)"
  svc="$(json_value "$json" MOCA_PROVISIONER_TOKEN)"
  json=''
  if { [[ -n "$priv" ]] && [[ -z "$pub" ]]; } || { [[ -z "$priv" ]] && [[ -n "$pub" ]]; }; then
    die 'moca-provisioner holds half an attach keypair: delete both MOCA_ATTACH_ keys and re-run to generate a matching pair'
  fi
  [[ -n "$svc" ]] || { log 'generating MOCA_PROVISIONER_TOKEN'; svc="$(rand_hex)"; }
  if [[ -z "$priv" ]]; then
    log 'generating the attach-token signing key (in the harness image)'
    GENKEYS_OUT="$(genkeys)" || die "could not run the key generator in $(harness_ref)"
    priv="$(generated_value SH_SESSION_TOKEN_PRIVATE_KEY '[A-Za-z0-9+/]+=*')"
    pub="$(generated_value SH_SESSION_TOKEN_PUBLIC_KEYS '[0-9a-f]{16}:[A-Za-z0-9+/]+=*')"
    GENKEYS_OUT=''
  fi
  (
    export S_0="$priv" S_1="$pub" S_2="$svc"
    apply_secret moca-provisioner "$NS" MOCA_ATTACH_PRIVATE_KEY MOCA_ATTACH_PUBLIC_KEYS MOCA_PROVISIONER_TOKEN
  )
  subshell_ok
}

# Turning SH_WORKLOAD_SANDBOXES off (load_setup_inputs, only when it was on). A workload's
# StatefulSet left behind would keep its pods attached with nothing to delete them, so this refuses
# while any exist, unless --delete-workload-sandboxes asked for them to go too. The provisioner is
# stopped first, so no activate can create sandboxes between the check and the delete; a refusal
# starts it again. The check and the delete use one selector. Then it removes the component's own
# objects: `apply -k` without the component would leave them running. The Secret moca-provisioner
# stays, unreferenced, as every generated Secret does.
WORKLOAD_SELECTOR='app=moca-workload-sandbox,app.kubernetes.io/managed-by=moca-provisioner'
disable_workload_sandboxes() {
  local sets waited=0
  if [[ -n "$(kc get deployment moca-provisioner -n "$NS" --ignore-not-found -o name)" ]]; then
    log 'SH_WORKLOAD_SANDBOXES off: stopping moca-provisioner before checking for workload sandboxes'
    kc scale deployment/moca-provisioner -n "$NS" --replicas=0 >/dev/null
    while [[ -n "$(kc get pods -n "$NS" -l app=moca-provisioner -o name)" ]]; do
      [[ "$waited" -lt "$SH_WAIT_SECONDS" ]] ||
        die "moca-provisioner's pod is still running ${SH_WAIT_SECONDS}s after scaling it to 0: see 'kubectl -n $NS get pods -l app=moca-provisioner'"
      sleep 1
      waited=$((waited + 1))
    done
  fi
  # A PVC (the user's data) or Secret can outlive its StatefulSet -- a DELETE answered 202 while the
  # claim's finalizer held it and was never repeated -- so those count as a workload's too.
  if [[ -n "$DELETE_WORKLOAD_SANDBOXES" ]]; then
    log "--delete-workload-sandboxes: deleting every workload's sandboxes in $SBX_NS"
    kc delete statefulsets,services,secrets,persistentvolumeclaims -n "$SBX_NS" -l "$WORKLOAD_SELECTOR" --ignore-not-found >/dev/null
  else
    sets="$(kc get statefulsets,persistentvolumeclaims,secrets -n "$SBX_NS" -l "$WORKLOAD_SELECTOR" -o name)"
    if [[ -n "$sets" ]]; then
      kc scale deployment/moca-provisioner -n "$NS" --replicas=1 >/dev/null ||
        log 'WARNING: could not start moca-provisioner again; re-run with SH_WORKLOAD_SANDBOXES=1'
      die "SH_WORKLOAD_SANDBOXES is being turned off, but workload sandboxes still exist in $SBX_NS ($(grep -c . <<<"$sets") StatefulSet(s), PVC(s) or Secret(s) labelled $WORKLOAD_SELECTOR). Delete those workloads first (DELETE /workloads/{id}, or mocactl workloads delete ID), or re-run with --delete-workload-sandboxes to delete their StatefulSets, Services, Secrets and PVCs"
    fi
  fi
  log 'SH_WORKLOAD_SANDBOXES off: removing moca-provisioner and its policies'
  kc delete -n "$NS" deployment/moca-provisioner service/moca-provisioner \
    networkpolicy/moca-provisioner networkpolicy/moca-provisioner-redis \
    networkpolicy/allow-openshift-dns-provisioner serviceaccount/moca-provisioner --ignore-not-found >/dev/null
  kc delete -n "$SBX_NS" role/moca-provisioner rolebinding/moca-provisioner \
    serviceaccount/moca-workload-sandbox podtemplate/moca-workload-sandbox \
    networkpolicy/moca-workload-sandbox networkpolicy/allow-dns-workload-sandbox \
    networkpolicy/allow-openshift-dns-workload-sandbox \
    networkpolicy/allow-seed-workload-sandbox \
    resourcequota/moca-sandbox --ignore-not-found >/dev/null
  kc delete validatingadmissionpolicybinding/moca-provisioner \
    validatingadmissionpolicy/moca-provisioner --ignore-not-found >/dev/null
}

# The provisioner's egress (workload-sandboxes/provisioner.yaml): the Kubernetes API server and
# nothing else, by address. Its in-cluster address is the `kubernetes` Service's ClusterIP (what
# KUBERNETES_SERVICE_HOST names) and, after kube-proxy's DNAT, the addresses in its EndpointSlices;
# CNIs differ in which of the two a NetworkPolicy sees, so both are allowed, each on its own port.
# Unreadable or empty is refused: falling back to 0.0.0.0/0 would undo the point. Also checks the
# admission policy's API (Kubernetes 1.30 or newer), which apply_stack would otherwise fail on.
kube_api_egress() {
  local svc slices apis
  # A failed read (auth, an unreachable API server) is not a missing API: kubectl's error shows.
  apis="$(kc get --raw /apis/admissionregistration.k8s.io/v1)" ||
    die 'SH_WORKLOAD_SANDBOXES=1: could not ask the API server which admission APIs it serves (kubectl'"'"'s error is above)'
  jq -e '[.resources[].name] | index("validatingadmissionpolicies")' <<<"$apis" >/dev/null ||
    die 'SH_WORKLOAD_SANDBOXES=1 needs ValidatingAdmissionPolicy (admissionregistration.k8s.io/v1: Kubernetes 1.30 or newer, OpenShift 4.17 or newer), which this cluster does not serve'
  svc="$(kc get service kubernetes -n default -o json)" ||
    die 'SH_WORKLOAD_SANDBOXES=1: could not read Service default/kubernetes, which the provisioner'"'"'s egress policy is built from'
  slices="$(kc get endpointslices -n default -l kubernetes.io/service-name=kubernetes -o json)" ||
    die 'SH_WORKLOAD_SANDBOXES=1: could not read the EndpointSlices of Service default/kubernetes, which the provisioner'"'"'s egress policy is built from'
  KUBE_API_EGRESS="$(jq -nc --argjson svc "$svc" --argjson sl "$slices" '
    def peer: {ipBlock: {cidr: (if test(":") then "\(.)/128" else "\(.)/32" end)}};
    [ { to: [$svc.spec.clusterIPs // [$svc.spec.clusterIP] | .[] | select(. != null and . != "None") | peer],
        ports: [$svc.spec.ports[] | {protocol: (.protocol // "TCP"), port: .port}] },
      { to: [$sl.items[].endpoints[]?.addresses[] | peer] | unique,
        ports: [$sl.items[].ports[]? | {protocol: (.protocol // "TCP"), port: .port}] | unique } ]
    | map(select((.to | length) > 0 and (.ports | length) > 0))')"
  [[ "$(jq length <<<"$KUBE_API_EGRESS")" == 2 ]] ||
    die 'SH_WORKLOAD_SANDBOXES=1: Service default/kubernetes has no ClusterIP or no endpoint addresses to build the provisioner'"'"'s egress policy from'
  log "provisioner egress: the Kubernetes API at $(jq -r '[.[].to[].ipBlock.cidr] | join(", ")' <<<"$KUBE_API_EGRESS")"
}

# The StorageClasses a mounted workload's PVC may use (spec §5.4, §6.3): SH_WORKLOAD_STORAGE_CLASSES,
# or the cluster's default class as rwo. They go to the provisioner and the workers as
# MOCA_WORKLOAD_STORAGE_CLASSES and to the admission policy as its allowlist, and the namespace quota
# holds every other class of the cluster at zero storage, a backstop should a request bypass both.
workload_storage_classes() {
  local json
  json="$(kc get storageclass -o json)" || json=''
  if [[ -n "$WORKLOAD_CLASSES_INPUT" ]]; then
    WORKLOAD_CLASSES="$WORKLOAD_CLASSES_INPUT"
    # A typo would install cleanly and leave every mounted activate Pending: refuse a class the
    # cluster does not have. Unlistable, only warned: the admission policy still holds the allowlist.
    if [[ -n "$json" ]]; then
      local c missing=''
      for c in $WORKLOAD_CLASSES; do
        jq -e --arg n "${c%:*}" 'any(.items[]; .metadata.name == $n)' <<<"$json" >/dev/null ||
          missing="${missing:+$missing, }${c%:*}"
      done
      [[ -z "$missing" ]] ||
        die "SH_WORKLOAD_STORAGE_CLASSES names StorageClass(es) this cluster does not have: $missing (kubectl get storageclass)"
    else
      log 'WARNING: could not list StorageClasses to check SH_WORKLOAD_STORAGE_CLASSES against them'
    fi
  else
    [[ -n "$json" ]] ||
      die 'SH_WORKLOAD_SANDBOXES=1: could not list StorageClasses to find the default one: set SH_WORKLOAD_STORAGE_CLASSES (<class>:rwo, comma-separated)'
    WORKLOAD_CLASSES="$(jq -r '[.items[] | select(.metadata.annotations["storageclass.kubernetes.io/is-default-class"] == "true") | .metadata.name] | first // empty' <<<"$json")"
    [[ -n "$WORKLOAD_CLASSES" ]] ||
      die 'SH_WORKLOAD_SANDBOXES=1: the cluster has no default StorageClass for workload PVCs: mark one default, or set SH_WORKLOAD_STORAGE_CLASSES (<class>:rwo, comma-separated)'
    WORKLOAD_CLASSES="$WORKLOAD_CLASSES:rwo"
  fi
  if [[ -n "$json" ]]; then
    OTHER_CLASSES="$(jq -r --arg allowed " $WORKLOAD_CLASSES " '.items[].metadata.name | select(. as $n | $allowed | contains(" " + $n + ":") | not)' <<<"$json" | tr '\n' ' ')"
    OTHER_CLASSES="${OTHER_CLASSES% }"
  else
    log 'WARNING: could not list StorageClasses: the moca-sandbox quota does not zero the classes outside SH_WORKLOAD_STORAGE_CLASSES (the admission policy still refuses them)'
  fi
  log "workload PVCs: StorageClasses $WORKLOAD_CLASSES"
}

ensure_secrets() {
  ensure_relay_secrets
  ensure_p4_tokens
  ensure_redis_secret
  ensure_mu1_secret
  ensure_test_user_secret
  ensure_sandbox_token_keys
  ensure_provisioner_secret
  ensure_release_secret
}

# The relay control listener's bearer (SH_RELAY_RELEASE_CONTROL=1 only, #338): MOCA_RELAY_RELEASE_TOKEN
# in moca-relay-release, a Secret of its own so it never touches moca-mu1 or moca-relay. Generated
# once and kept, like every Secret here; to rotate it, delete the key and re-run, and its digest
# (RELEASE_TOKEN_HASH, on both pod templates) rolls the relay and the control plane, which read it
# only at boot. It must differ from every other bearer either pod holds -- the relay refuses to boot
# on one equal to its attach, exec or P4 tokens, the control plane on one equal to its exchange token
# -- so a fresh one is drawn again on a clash and a kept one that clashes is refused, naming keys only.
# in_lines VALUE LINES: VALUE is one of LINES. A builtin loop, so no value reaches an argv (a grep
# would carry it in its pattern).
in_lines() {
  local l
  while IFS= read -r l; do [[ "$l" != "$1" ]] || return 0; done <<<"$2"
  return 1
}
ensure_release_secret() {
  [[ "$RELEASE_CONTROL" == 1 ]] || return 0
  local json tok others
  json="$(secret_json moca-relay-release "$NS")"
  tok="$(json_value "$json" MOCA_RELAY_RELEASE_TOKEN)"
  others="$(
    secret_json moca-relay "$NS" | jq -r '.data // {} | .[] | @base64d'
    secret_json "$P4_TOKENS_SECRET" "$NS" | jq -r '.data // {} | .[] | @base64d'
    secret_json moca-mu1 "$NS" | jq -r '.data // {} | (.SH_EXCHANGE_TOKEN // empty) | @base64d'
  )"
  if [[ -n "$tok" ]]; then
    printf '%s' "$tok" | grep -qE '^[[:graph:]]{32,}$' ||
      die 'moca-relay-release MOCA_RELAY_RELEASE_TOKEN is not 32+ printable characters: delete the key and re-run (this rotates it)'
    ! in_lines "$tok" "$others" ||
      die 'moca-relay-release MOCA_RELAY_RELEASE_TOKEN equals another bearer of the relay or the control plane: delete the key and re-run (this rotates it)'
  else
    log 'generating MOCA_RELAY_RELEASE_TOKEN'
    tok="$(rand_hex)"
    while in_lines "$tok" "$others"; do tok="$(rand_hex)"; done
  fi
  (
    export S_0="$tok"
    apply_secret moca-relay-release "$NS" MOCA_RELAY_RELEASE_TOKEN
  )
  subshell_ok
  RELEASE_TOKEN_HASH="$(printf '%s' "$tok" | sha256 | cut -c1-16)"
}

# combined and sandbox: the relay verifies sandbox tokens, so it needs the signer's PUBLIC keyset.
# That is the session signer: the control plane mints sandbox tokens with the same key as API
# tokens and keeps them apart by type, audience and issuer (spec §3.3). So this is a COPY of
# moca-mu1's SH_SESSION_TOKEN_PUBLIC_KEYS under the name the relay's env reads, not a new keypair --
# a second keypair would verify nothing the control plane signs.
#
# A copy and not a projected volume because the relay reads it as an env var, and the public half
# is not secret. It is rewritten on every run, so rotating the signing key cannot leave the relay
# verifying against a stale keyset.
ensure_sandbox_token_keys() {
  if ! serves_sbx; then
    # Only when there is something to remove: see served_sbx_before.
    ! served_sbx_before || kc delete secret sbx-token-keys -n "$NS" --ignore-not-found >/dev/null
    return 0
  fi
  local json pub
  json="$(secret_json moca-mu1 "$NS")"
  pub="$(json_value "$json" SH_SESSION_TOKEN_PUBLIC_KEYS)"
  json=''
  [[ -n "$pub" ]] || die 'moca-mu1 holds no SH_SESSION_TOKEN_PUBLIC_KEYS, which the relay needs to verify sandbox tokens: delete both key halves and re-run to generate a matching pair'
  SBX_TOKEN_KEYS_DIGEST="$(printf '%s' "$pub" | sha256)"
  (
    export S_0="$pub"
    apply_secret sbx-token-keys "$NS" PUBLIC_KEYS
  )
  subshell_ok
}

# --- Settings, TLS, SCC, the generated overlay, apply, wait (spec §4.1 steps 5-7) -----------------
SUP_HOST=''
CP_HOST=''
RELAY_HOST=''
SETTINGS_HASH=''
# The same hash WITHOUT the sandbox half: what a pod that reads only moca-settings should roll on.
# The supervisor is the one such pod (it reads the tiers), and on a combined stack the full hash
# would restart it for a changed template or quota it never looks at. Equal to SETTINGS_HASH on a
# harness stack, by construction -- the same two fields -- so nothing about a harness rollout
# depends on which of the two a caller picks.
CORE_SETTINGS_HASH=''
# ADR-0045: sha256 of the test-user secret ('' when test users are off), set by
# ensure_test_user_secret and folded into SETTINGS_HASH so a changed secret rolls the pods.
TEST_USER_SECRET_DIGEST=''
# The sandbox tiers (derive_tiers): both '' on a single-tier stack. STORED_DEFAULT_TIER is the sticky
# SH_SANDBOX_DEFAULT_TIER input as resolved by load_setup_inputs (possibly ''); DEFAULT_TIER is what
# moca-settings gets.
TIERS=''
DEFAULT_TIER=''
STORED_DEFAULT_TIER=''
# SH_WORKSPACE_IDLE as resolved by write_settings (sticky; empty is DEFAULT_WORKSPACE_IDLE), which
# write_overlay stamps on the sandbox pod template (#338).
WORKSPACE_IDLE=''
GEN_DIR=''
RELAY_CA="$K8S_DIR/.generated/ocp/moca-relay-ca.crt"
# The supervisor's self-issued certificate, when it has one (refresh_supervisor_ca), and on
# --target ocp the file mocactl users trust: that certificate plus the cluster's ingress CA (#432).
SUP_CA=''
TRUST_CA="$K8S_DIR/.generated/ocp/moca-ca.crt"
P4_BUNDLES="$K8S_DIR/.generated/ocp/p4"
ROUTE_CERT_MADE=''

route_hosts() {
  local domain
  domain="$(oc get ingresses.config/cluster -o jsonpath='{.spec.domain}')"
  [[ -n "$domain" ]] || die 'could not read the cluster apps domain (ingresses.config/cluster .spec.domain)'
  SUP_HOST="moca-$NS.$domain"
  CP_HOST="moca-control-plane-$NS.$domain"
  RELAY_HOST="moca-relay-$NS.$domain"
}

# The client id as resolved by write_settings (sticky: the earlier run's value when
# SH_GITHUB_CLIENT_ID is unset -- except for CI_CLIENT_ID, which is derived per target rather than
# inherited). write_overlay and wait_ready decide replicas from this, never from the raw
# environment, so a re-run without the variable keeps the control plane running.
CLIENT_ID=''
# kind-ci's stand-in for a real GitHub App: derived by write_settings on that target, and discarded
# when read back on any other one. kind and kind-ci share one cluster, hence one moca-settings, so a
# stored copy of this is a CI leftover and never an operator's id (#429).
CI_CLIENT_ID='Iv1.k8s-smoke-unused'
client_id() { printf '%s' "$CLIENT_ID"; }

# The oidc issuer as resolved by write_settings, same stickiness. A login is possible when EITHER
# provider is configured, so write_overlay consults both -- a stack switched from github to oidc
# keeps its replicas even as SH_GITHUB_CLIENT_ID goes empty.
OIDC_ISSUER=''
oidc_issuer() { printf '%s' "$OIDC_ISSUER"; }

# Memoised across the write_settings + print_access callers so the stored-URL lookup only
# issues one kubectl get per run. Cleared on each public_harness_url call that resolves
# fresh, which only happens the first time per setup.
PUBLIC_HARNESS_URL=''
public_harness_url() {
  [[ -z "$PUBLIC_HARNESS_URL" ]] || { printf '%s' "$PUBLIC_HARNESS_URL"; return; }
  # On port-forward-reached stacks: a given SH_PUBLIC_HARNESS_URL wins (set-but-empty clears back
  # to the default -- the same unset/set-empty convention as every other sticky input); otherwise
  # the stored value in moca-settings; otherwise the default. parse_args validates a given value.
  # A stored value is accepted only if it still has the port-forward shape: a run that had Routes
  # on would have stored the Route URL, and reusing that on a Routes-off re-run would advertise a
  # dead host and break the printed port extraction.
  if is_kind || [[ "$TARGET" == ocp-single && -z "$ROUTE_DOMAIN" ]]; then
    if [[ -n "${SH_PUBLIC_HARNESS_URL+x}" ]]; then
      PUBLIC_HARNESS_URL="${SH_PUBLIC_HARNESS_URL:-http://127.0.0.1:8080}"
    else
      local stored
      stored="$(cm_value "$(configmap_json moca-settings)" SH_PUBLIC_HARNESS_URL)"
      [[ "$stored" =~ ^http://[^/[:space:]]+:[0-9]{1,5}/?$ ]] || stored=''
      PUBLIC_HARNESS_URL="${stored:-http://127.0.0.1:8080}"
    fi
  elif [[ "$TARGET" == ocp-single ]]; then PUBLIC_HARNESS_URL="https://moca.$ROUTE_DOMAIN"
  else PUBLIC_HARNESS_URL="https://$SUP_HOST"; fi
  printf '%s' "$PUBLIC_HARNESS_URL"
}

# sha256: stdin's SHA-256, hex. sha256sum (Linux, coreutils) or shasum (macOS), whichever is present.
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1
}

# Non-secret settings, read by the control plane (and the tiers by the supervisor too) through
# configMapKeyRef. Env from a ConfigMap is read only at container start, so write_overlay stamps
# SETTINGS_HASH on both pod templates: a change rolls them through the apply itself. Nothing
# remembers "changed" between runs, so a run that writes new settings and then fails cannot lose the
# roll -- the next run renders the same new hash.
#
# The pre-0.8 catalog allow-list's only copy: a hand-patched literal env on the control plane
# Deployment (the manifests did not wire the setting until 5615ffd6, so an operator patch was the
# only way to set it on k8s). Prints its value, or nothing when the Deployment or the entry is
# missing or the entry is a valueFrom this script applied. `|| return $?`: read through
# write_settings' command substitution, a failed read must still abort there, not read as absent.
hand_patched_catalog_hosts() {
  local json
  json="$(deployment_json)" || return $?
  [[ -n "$json" ]] || return 0
  printf '%s' "$json" | jq -r '
    [.spec.template.spec.containers[]? | select(.name == "control-plane")
      | .env[]? | select(.name == "SH_MODEL_CATALOG_HOSTS" and has("value")) | .value] | first // empty'
}

# Sticky: each input variable that is UNSET keeps the value moca-settings already holds; one that
# is set, even to empty (SH_ADMIN_SUBJECTS=), replaces it. SH_PUBLIC_HARNESS_URL is an input on
# port-forward-reached targets (public_harness_url); on Route-reached stacks it is derived from
# the Route host every run (load_setup_inputs refuses a given value once ROUTE_DOMAIN resolves on).
# SH_SANDBOX_TIERS and SH_SANDBOX_DEFAULT_TIER are derived too, by derive_tiers from the stack
# (its sticky input lives in moca-setup). They are written even when '' so every stack hashes the
# same key set; an empty token lifetime is the control plane's default, an empty catalog allow-list
# its own, an empty LEAF_RESULT_TTL_SECONDS the 604800 both tiers default to, an empty
# SH_ASYNC_DRAIN the async drain off, and an empty SH_WORKSPACE_IDLE DEFAULT_WORKSPACE_IDLE.
write_settings() {
  local before after admins fb api_ttl session_ttl catalog_hosts catalog_src url
  local idp oidc_issuer oidc_client_id oidc_redirect oidc_scope oidc_per_source hops drain result_ttl idle
  before="$(configmap_json moca-settings)"
  if [[ -n "${SH_GITHUB_CLIENT_ID+x}" ]]; then
    CLIENT_ID="$SH_GITHUB_CLIENT_ID"
  else
    CLIENT_ID="$(cm_value "$before" SH_GITHUB_CLIENT_ID)"
    # A stored CI_CLIENT_ID is not an operator's id: kind and kind-ci share one moca-settings, so an
    # earlier kind-ci run leaves it behind, and inheriting it would render the control plane at 1
    # replica with an id nobody can log in with, instead of 0 and write_overlay's warning (#429).
    # Dropped here, then re-derived (same string, so the hash does not move) on kind-ci itself.
    if [[ "$CLIENT_ID" == "$CI_CLIENT_ID" && "$TARGET" != kind-ci ]]; then CLIENT_ID=''; fi
  fi
  # The oidc block, same sticky convention: a re-run without the variables keeps the stored
  # values; a set-but-empty one clears it. SH_IDENTITY_PROVIDER='' means github (the control
  # plane's default), never a third state.
  if [[ -n "${SH_IDENTITY_PROVIDER+x}" ]]; then idp="$SH_IDENTITY_PROVIDER"; else idp="$(cm_value "$before" SH_IDENTITY_PROVIDER)"; fi
  if [[ -n "${SH_OIDC_ISSUER+x}" ]]; then oidc_issuer="$SH_OIDC_ISSUER"; else oidc_issuer="$(cm_value "$before" SH_OIDC_ISSUER)"; fi
  if [[ -n "${SH_OIDC_CLIENT_ID+x}" ]]; then oidc_client_id="$SH_OIDC_CLIENT_ID"; else oidc_client_id="$(cm_value "$before" SH_OIDC_CLIENT_ID)"; fi
  if [[ -n "${SH_OIDC_REDIRECT_URI+x}" ]]; then oidc_redirect="$SH_OIDC_REDIRECT_URI"; else oidc_redirect="$(cm_value "$before" SH_OIDC_REDIRECT_URI)"; fi
  if [[ -n "${SH_OIDC_SCOPE+x}" ]]; then oidc_scope="$SH_OIDC_SCOPE"; else oidc_scope="$(cm_value "$before" SH_OIDC_SCOPE)"; fi
  if [[ -n "${SH_OIDC_MAX_PENDING_PER_SOURCE+x}" ]]; then oidc_per_source="$SH_OIDC_MAX_PENDING_PER_SOURCE"; else oidc_per_source="$(cm_value "$before" SH_OIDC_MAX_PENDING_PER_SOURCE)"; fi
  idp="${idp:-github}"
  [[ "$idp" == github || "$idp" == oidc ]] ||
    die "SH_IDENTITY_PROVIDER must be exactly 'github' or 'oidc' (got '$idp')"
  if [[ "$idp" == oidc ]]; then
    [[ -n "$oidc_issuer" ]] || die 'SH_IDENTITY_PROVIDER=oidc needs SH_OIDC_ISSUER (the provider issuer URL)'
    [[ -n "$oidc_client_id" ]] || die 'SH_IDENTITY_PROVIDER=oidc needs SH_OIDC_CLIENT_ID'
    [[ -n "$oidc_redirect" ]] || die 'SH_IDENTITY_PROVIDER=oidc needs SH_OIDC_REDIRECT_URI (the control plane callback URL registered with the provider)'
    [[ -n "$oidc_scope" ]] || oidc_scope='openid email profile'
    # The oidc keys travel together; OIDC_ISSUER feeds write_overlay's replica decision. An empty
    # per-source bound stays empty: the control plane's default (20).
    valid_count "$oidc_per_source" ||
      die "moca-settings holds SH_OIDC_MAX_PENDING_PER_SOURCE='$oidc_per_source': re-run with it set to a whole number (0 is off), or set but empty (SH_OIDC_MAX_PENDING_PER_SOURCE=) for the default"
  else
    oidc_issuer='' oidc_client_id='' oidc_redirect='' oidc_scope='' oidc_per_source=''
  fi
  # The client address behind the Route (#716), same sticky convention. Empty means 1, not the
  # control plane's 0: every target reaches the control plane through the router (its Routes pin
  # set-forwarded-headers: append) or a port-forward (no header, so the socket peer), and 0 behind
  # the router would key every login by the router's address.
  if [[ -n "${SH_TRUSTED_PROXY_HOPS+x}" ]]; then hops="$SH_TRUSTED_PROXY_HOPS"; else hops="$(cm_value "$before" SH_TRUSTED_PROXY_HOPS)"; fi
  valid_count "$hops" ||
    die "moca-settings holds SH_TRUSTED_PROXY_HOPS='$hops': re-run with it set to a whole number, or set but empty (SH_TRUSTED_PROXY_HOPS=) for the default"
  hops="${hops:-1}"
  # The container sandboxes' idle reclaim (#338), same sticky convention; empty means
  # DEFAULT_WORKSPACE_IDLE, written out like the hop count so the stored value is what runs.
  if [[ -n "${SH_WORKSPACE_IDLE+x}" ]]; then idle="$SH_WORKSPACE_IDLE"; else idle="$(cm_value "$before" SH_WORKSPACE_IDLE)"; fi
  valid_workspace_idle "$idle" ||
    die "moca-settings holds SH_WORKSPACE_IDLE='$idle': re-run with it set to a duration such as 8h or 1h30m, or set but empty (SH_WORKSPACE_IDLE=) for the default"
  idle="${idle:-$DEFAULT_WORKSPACE_IDLE}"
  WORKSPACE_IDLE="$idle"
  OIDC_ISSUER="$oidc_issuer"
  if [[ -z "$CLIENT_ID" && "$TARGET" == kind-ci ]]; then
    # The CI smoke mints its own API tokens; no login ever runs, but the control plane needs a value.
    CLIENT_ID="$CI_CLIENT_ID"
  fi
  if [[ -n "${SH_ADMIN_SUBJECTS+x}" ]]; then admins="$SH_ADMIN_SUBJECTS"; else admins="$(cm_value "$before" SH_ADMIN_SUBJECTS)"; fi
  if [[ -n "${SH_ALLOW_OPERATOR_FALLBACK+x}" ]]; then fb="$SH_ALLOW_OPERATOR_FALLBACK"; else fb="$(cm_value "$before" SH_ALLOW_OPERATOR_FALLBACK)"; fi
  fb="${fb:-false}"
  if [[ -n "${SH_API_TOKEN_TTL_SECONDS+x}" ]]; then api_ttl="$SH_API_TOKEN_TTL_SECONDS"; else api_ttl="$(cm_value "$before" SH_API_TOKEN_TTL_SECONDS)"; fi
  if [[ -n "${SH_SESSION_TOKEN_TTL_SECONDS+x}" ]]; then session_ttl="$SH_SESSION_TOKEN_TTL_SECONDS"; else session_ttl="$(cm_value "$before" SH_SESSION_TOKEN_TTL_SECONDS)"; fi
  # The async drain and the leaf-result TTL (#389), same sticky convention. Both are read from this
  # ConfigMap by the SUPERVISOR as well as the control plane (base/supervisor.yaml, optional refs),
  # which is the whole reason they live here: an operator who exports SH_ASYNC_DRAIN=1 for a re-run
  # expects the workers to drain, and a key setup.sh never writes leaves them off forever.
  if [[ -n "${SH_ASYNC_DRAIN+x}" ]]; then drain="$SH_ASYNC_DRAIN"; else drain="$(cm_value "$before" SH_ASYNC_DRAIN)"; fi
  if [[ -n "${LEAF_RESULT_TTL_SECONDS+x}" ]]; then result_ttl="$LEAF_RESULT_TTL_SECONDS"; else result_ttl="$(cm_value "$before" LEAF_RESULT_TTL_SECONDS)"; fi
  catalog_src='moca-settings'
  if [[ -n "${SH_MODEL_CATALOG_HOSTS+x}" ]]; then
    catalog_hosts="$SH_MODEL_CATALOG_HOSTS"
  else
    catalog_hosts="$(cm_value "$before" SH_MODEL_CATALOG_HOSTS)"
    # A pre-0.8 moca-settings has no catalog key at all (5615ffd6 introduced it), so the only
    # copy of the allow-list is the hand patch on the control plane Deployment: carry it over
    # before strip_catalog_hosts_env removes the env, or the strip would delete it. has(), not
    # cm_value's emptiness -- an empty key is the operator's cleared allow-list and stays cleared.
    # Precedence: a value given for this run, then moca-settings, then the hand patch.
    if [[ "$(printf '%s' "$before" | jq -r '.data // {} | has("SH_MODEL_CATALOG_HOSTS")')" != true ]]; then
      catalog_hosts="$(hand_patched_catalog_hosts)"
      catalog_src='the hand-patched SH_MODEL_CATALOG_HOSTS env on deployment/moca-control-plane'
    fi
  fi
  # SH_PUBLIC_HARNESS_URL is sticky on port-forward-reached stacks (public_harness_url reads
  # moca-settings when the env var is unset); Route-reached stacks always derive from the Route host.
  url="$(public_harness_url)"
  # A given value was checked in parse_args; a stored one names where it came from, and how to clear it.
  valid_ttl "$api_ttl" ||
    die "moca-settings holds SH_API_TOKEN_TTL_SECONDS='$api_ttl': re-run with it set to a whole number of seconds, or set but empty (SH_API_TOKEN_TTL_SECONDS=) for the default"
  valid_ttl "$session_ttl" ||
    die "moca-settings holds SH_SESSION_TOKEN_TTL_SECONDS='$session_ttl': re-run with it set to a whole number of seconds, or set but empty (SH_SESSION_TOKEN_TTL_SECONDS=) for the default"
  # A stored value, like the lifetimes above. The TTL crashes the control plane and every worker at
  # BOOT if it is not a positive integer (turn-record.ts resultTtlSeconds throws), so a bad stored
  # one must stop here rather than after the apply.
  valid_ttl "$result_ttl" ||
    die "moca-settings holds LEAF_RESULT_TTL_SECONDS='$result_ttl': re-run with it set to a whole number of seconds, or set but empty (LEAF_RESULT_TTL_SECONDS=) for the default"
  [[ -z "$drain" || "$drain" == 1 ]] ||
    die "moca-settings holds SH_ASYNC_DRAIN='$drain': re-run with it set to 1, or set but empty (SH_ASYNC_DRAIN=) to turn the async drain off"
  valid_catalog_hosts "$catalog_hosts" ||
    die "$catalog_src holds SH_MODEL_CATALOG_HOSTS='$catalog_hosts': re-run with it set to comma-separated bare hostnames, or set but empty (SH_MODEL_CATALOG_HOSTS=) for the control plane's default"
  # Valid but long: a stray extra digit must not mint near-permanent bearer tokens unnoticed.
  ((${api_ttl:-0} <= 604800)) ||
    log "WARNING: SH_API_TOKEN_TTL_SECONDS=$api_ttl is over 7 days: every API token a login mints stays valid that long"
  ((${session_ttl:-0} <= 604800)) ||
    log "WARNING: SH_SESSION_TOKEN_TTL_SECONDS=$session_ttl is over 7 days: every session token stays valid that long"
  after="$(jq -ncS --arg id "$CLIENT_ID" --arg admins "$admins" --arg url "$url" \
    --arg fb "$fb" --arg tiers "$TIERS" --arg dtier "$DEFAULT_TIER" --arg api_ttl "$api_ttl" --arg session_ttl "$session_ttl" \
    --arg catalog_hosts "$catalog_hosts" --arg test_users "$TEST_USERS" \
    --arg idp "$idp" --arg oidc_issuer "$oidc_issuer" --arg oidc_client_id "$oidc_client_id" \
    --arg oidc_redirect "$oidc_redirect" --arg oidc_scope "$oidc_scope" \
    --arg oidc_per_source "$oidc_per_source" --arg hops "$hops" \
    --arg drain "$drain" --arg result_ttl "$result_ttl" --arg idle "$idle" \
    '{SH_GITHUB_CLIENT_ID: $id, SH_ADMIN_SUBJECTS: $admins, SH_PUBLIC_HARNESS_URL: $url, SH_ALLOW_OPERATOR_FALLBACK: $fb,
      SH_SANDBOX_TIERS: $tiers, SH_SANDBOX_DEFAULT_TIER: $dtier,
      SH_API_TOKEN_TTL_SECONDS: $api_ttl, SH_SESSION_TOKEN_TTL_SECONDS: $session_ttl,
      SH_MODEL_CATALOG_HOSTS: $catalog_hosts, SH_TEST_USERS: $test_users,
      SH_IDENTITY_PROVIDER: $idp, SH_OIDC_ISSUER: $oidc_issuer, SH_OIDC_CLIENT_ID: $oidc_client_id,
      SH_OIDC_REDIRECT_URI: $oidc_redirect, SH_OIDC_SCOPE: $oidc_scope,
      SH_OIDC_MAX_PENDING_PER_SOURCE: $oidc_per_source, SH_TRUSTED_PROXY_HOPS: $hops,
      SH_ASYNC_DRAIN: $drain, LEAF_RESULT_TTL_SECONDS: $result_ttl, SH_WORKSPACE_IDLE: $idle}')"
  jq -n --arg ns "$NS" --argjson data "$after" \
    '{apiVersion: "v1", kind: "ConfigMap", metadata: {name: "moca-settings", namespace: $ns}, data: $data}' |
    kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
  # The sandboxes' copy (#338). A configMapKeyRef reads only its own namespace, and the sandboxes
  # run in $SBX_NS, so they cannot read moca-settings; moca-settings stays the sticky store and the
  # one place an operator reads, and this holds only what the sandboxes' worker reads. Its own name,
  # because on ocp-single $SBX_NS is $NS.
  jq -n --arg ns "$SBX_NS" --arg idle "$idle" \
    '{apiVersion: "v1", kind: "ConfigMap", metadata: {name: "moca-sandbox-settings", namespace: $ns}, data: {SH_WORKSPACE_IDLE: $idle}}' |
    kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
  write_sbx_settings
  # The digest joins the HASH INPUT only -- never the ConfigMap, which holds nothing secret. The
  # sandboxes' key does not: neither the control plane nor the supervisor reads it, and write_overlay
  # stamps it on the sandbox pod template instead, so a change rolls only the sandboxes.
  # sbx-settings joins it so that changing a template, the exec host or the enrolment flag rolls
  # the control plane and the relay -- and only those two: the supervisor stamps CORE_SETTINGS_HASH
  # (below), since it reads none of those keys. APPENDED ONLY WHEN IT EXISTS. A harness stack has to hash
  # the same two fields it always hashed: `printf '%s\n%s\n%s' A B ''` is "A\nB\n", not "A\nB", so
  # a third field that is always present moves EVERY deployed harness stack's hash and rolls both
  # pod templates carrying moca.dev/settings-hash once on the first run after upgrading -- which is
  # precisely the rollout this feature was designed not to cause.
  # TWO printfs rather than one with a conditional suffix: `$(printf ...)` strips trailing
  # newlines, so assembling the input in a variable first would ALSO change a harness stack's hash
  # (it drops the newline the two-field form ends with). The pinned harness case in setup.test.sh
  # caught exactly that, which is why it compares the value and not the number of keys.
  local settings_json
  settings_json="$(printf '%s' "$after" | jq -cS 'del(.SH_WORKSPACE_IDLE)')"
  CORE_SETTINGS_HASH="$(printf '%s\n%s' "$settings_json" "$TEST_USER_SECRET_DIGEST" | sha256)"
  if [[ -z "$SBX_SETTINGS_JSON" ]]; then
    SETTINGS_HASH="$CORE_SETTINGS_HASH"
  else
    SETTINGS_HASH="$(printf '%s\n%s\n%s' "$settings_json" "$TEST_USER_SECRET_DIGEST" "$SBX_SETTINGS_JSON" | sha256)"
  fi
  # The relay's own stamp: the settings hash plus the two things it reads at start which the hash
  # cannot see. Empty on a harness stack, where write_overlay stamps nothing on the relay at all.
  SBX_RELAY_HASH=''
  ! serves_sbx ||
    SBX_RELAY_HASH="$(printf '%s\n%s' "$SETTINGS_HASH" "$SBX_TOKEN_KEYS_DIGEST" | sha256)"
}

# combined and sandbox: the sandbox half's settings, in a ConfigMap OF ITS OWN (sbx-settings), which
# the patches of overlays/ocp-single/<profile> read. Not keys in moca-settings, for two reasons: a harness
# stack's moca-settings keeps exactly the keys it had, so nothing about its rollout changes because
# this feature exists; and deploy/sbx/setup.sh's ocp-combined overlay already reads this same name,
# so the two installers share one contract for the sandbox settings.
#
# Only the REQUIRED four are always written -- SH_ALLOWED_SUBJECTS, SH_SANDBOX_TEMPLATES,
# SH_SANDBOX_EXEC_ENDPOINT and SH_SANDBOX_TOKEN_ISSUER. The jq object below names six: the exec CA
# and the enrolment flag are dropped when empty (`with_entries(select(.value != ""))`), so a stack
# with an operator certificate and no test users emits four, a self-signed one five, and both of
# those plus enrolled test users six. The rest of what the overlay reads is `optional` there, so the
# control plane's own defaults apply (sandbox-config.ts) and an operator who wants a different
# lifetime or quota edits this ConfigMap -- which is also what the next run's settings hash sees.
write_sbx_settings() {
  if ! serves_sbx; then
    # Removed when the profile goes back to harness, so a later combined run cannot inherit a
    # stale exec host or template list from a stack that has been reshaped since -- and only then,
    # so a harness stack that never served sandboxes issues no delete at all.
    #
    # Every object has to be named: `kubectl apply -k` does NOT prune, so dropping the component
    # from the render leaves them running -- measured on a real cluster, where a switch back to
    # harness left the worker Deployment burning quota and the exec Route answering for a backend
    # whose sidecar the same run had just removed. The relay's own objects (its sidecar container)
    # do go with the apply, because that Deployment stays in the render and loses the patch.
    #
    # sbx-exec-tls is deliberately kept, as moca-supervisor-tls is kept when Routes are turned
    # off: it may hold an operator certificate this installer did not mint and cannot re-create.
    if served_sbx_before; then
      log "the stack was deployed with --profile $WAS_PROFILE and is now harness: removing the sandbox service's objects (sbx-exec-tls is kept, in case it holds your own certificate)"
      kc delete configmap sbx-settings -n "$NS" --ignore-not-found >/dev/null
      kc delete deployment sbx-worker -n "$NS" --ignore-not-found >/dev/null
      kc delete service sbx-relay-exec-tls -n "$NS" --ignore-not-found >/dev/null
      kc delete route sbx-exec -n "$NS" --ignore-not-found >/dev/null
      kc delete networkpolicy sbx-worker sbx-worker-dns sbx-relay-exec-from-router \
        sbx-relay-attach-from-worker -n "$NS" --ignore-not-found >/dev/null
    fi
    SBX_SETTINGS_JSON=''
    return 0
  fi
  # The one template, backed by the one worker overlays/ocp-single/<profile> installs -- the
  # sandbox component on --profile sandbox, the combined one on --profile combined. Its worker id
  # must match WORKER_RE (sandbox-config.ts) -- letters, digits and underscores, no dashes -- which
  # is why the worker is a Deployment with a literal SANDBOX_ID rather than a StatefulSet pod.
  local templates
  templates="$(jq -nc --arg w "$SBX_WORKER_ID" '[{id: "default", worker: $w, description: "Container sandbox (bash)", tools: ["bash"]}]')"
  # The port is 443: the exec Route is passthrough, so the router hands the TLS connection to the
  # sidecar unchanged. A DNS NAME, never an IP -- a gRPC client derives the TLS servername from the
  # host and Node refuses to set it to an IP address, which fails at the first `sbx run`, long
  # after the sandbox was created.
  SBX_SETTINGS_JSON="$(jq -ncS --arg subjects "$ALLOWED_SUBJECTS" --argjson templates "$templates" \
    --arg endpoint "$SBX_EXEC_HOST:443" --arg ca "$SBX_EXEC_CA" --arg enrolled "$SBX_TEST_USERS_ENROLLED" \
    '{SH_ALLOWED_SUBJECTS: $subjects, SH_SANDBOX_TEMPLATES: ($templates | tojson),
      SH_SANDBOX_EXEC_ENDPOINT: $endpoint, SH_SANDBOX_TOKEN_ISSUER: "sbx-control-plane",
      SH_SANDBOX_EXEC_CA: $ca, SH_SANDBOX_TEST_USERS_ENROLLED: $enrolled}
      | with_entries(select(.value != ""))')"
  jq -n --arg ns "$NS" --argjson data "$SBX_SETTINGS_JSON" \
    '{apiVersion: "v1", kind: "ConfigMap", metadata: {name: "sbx-settings", namespace: $ns}, data: $data}' |
    kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
}

# kind-ci's mock model, from the file itself: no kustomization reads outside its root.
ensure_mock_model() {
  [[ "$TARGET" == kind-ci ]] || return 0
  kc create configmap moca-mock-model -n "$NS" \
    --from-file=mock-anthropic.mjs="$REPO_ROOT/deploy/microvm/mock-anthropic.mjs" --dry-run=client -o json |
    kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
}

# route_cert SECRET HOST CERT KEY CA: a passthrough Route needs a certificate valid for HOST, which
# service-ca cannot issue. With CERT/KEY (an operator certificate), install them into SECRET.
# Otherwise -- only when SECRET does not exist yet -- generate a self-signed one for HOST, valid
# 825 days, and write its certificate to CA. Sets ROUTE_CERT_MADE=self-signed when it generated one.
# Never call this inside $(...): a command substitution drops set -e, and a failed GET there would
# read as "absent" and replace an operator certificate.
route_cert() {
  local secret="$1" host="$2" cert="$3" key="$4" ca="$5" existing dir
  ROUTE_CERT_MADE=''
  if [[ -n "$cert" ]]; then
    log "installing the $secret certificate from $cert"
    kc create secret tls "$secret" -n "$NS" --cert="$cert" --key="$key" --dry-run=client -o json |
      kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
    return 0
  fi
  # Absent reads as empty; any other API error aborts (set -e, outside any conditional), so an
  # unreadable operator certificate is never replaced by a self-signed one.
  existing="$(kc get secret "$secret" -n "$NS" --ignore-not-found -o name)"
  [[ -z "$existing" ]] || return 0
  mkdir -p "$(dirname "$ca")"
  dir="$(mktemp -d)"
  # A subshell, so its EXIT trap removes the private key on every path: success, a failed openssl,
  # a failed apply (set -e exits the subshell; the caller then aborts on its status).
  (
    trap 'rm -rf "$dir"' EXIT
    chmod 700 "$dir"
    # The CN is the host's FIRST LABEL, not the whole host: a CN is an X.509 DirectoryString
    # capped at 64 bytes, and a Route host can exceed that on its own -- a ROKS-style
    # moca-relay-<ns>.<cluster>-<hash>-0000.<region>.containers.appdomain.cloud is 77 characters,
    # which makes openssl refuse the certificate outright ("string too long", maxsize=64) and so
    # makes Routes impossible on such a cluster. The authoritative name is the SAN below, which has
    # no such limit and is what every current client verifies against (RFC 6125: the CN is legacy
    # and ignored when a subjectAltName is present).
    # openssl's stderr is progress noise on success; on failure it is the reason, so show it.
    if ! openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=${host%%.*}" \
      -addext "subjectAltName=DNS:$host" -keyout "$dir/tls.key" -out "$ca" 2>"$dir/openssl.err"; then
      cat "$dir/openssl.err" >&2
      die "openssl could not create the self-signed certificate for $host"
    fi
    kc create secret tls "$secret" -n "$NS" --cert="$ca" --key="$dir/tls.key" --dry-run=client -o json |
      kc apply --server-side --force-conflicts --field-manager=moca-setup -f - >/dev/null
  )
  subshell_ok
  ROUTE_CERT_MADE=self-signed
}

# combined and sandbox: the exec Route's certificate, for the relay's TLS sidecar. Its own Secret and
# its own CA file, because it serves a DIFFERENT host from the supervisor's Route and a certificate
# is valid for the name in it -- a gRPC client checks the host it dialled against the SAN, and
# reuses nothing from moca-supervisor-tls.
#
# Self-signed by default, as the supervisor's. When it is, the PEM travels to the control plane as
# SH_SANDBOX_EXEC_CA and from there to every `sbx` client in its bundle: without that an sbx client
# cannot verify the Route and every exec fails the handshake.
ensure_exec_tls() {
  serves_sbx || return 0
  local ca="$K8S_DIR/.generated/ocp-single/sbx-exec-ca.crt"
  # Self-signed, and kept across runs: route_cert leaves an existing Secret alone, so an operator
  # can replace sbx-exec-tls by hand with their own pair. Supplying one as an argument, and rolling
  # the relay when it changes, is a follow-up.
  route_cert sbx-exec-tls "$SBX_EXEC_HOST" '' '' "$ca"
  [[ "$ROUTE_CERT_MADE" != self-signed ]] ||
    log "the exec Route for $SBX_EXEC_HOST uses a SELF-SIGNED certificate, which every sbx client receives as its CA"
  # route_cert writes the PEM only when it generated a self-signed certificate this run; on a
  # re-run the Secret is kept and nothing is written, so read it back from the Secret instead --
  # otherwise SH_SANDBOX_EXEC_CA would go empty on the second run and clients would stop trusting
  # a Route that had not changed. self_issued_crt returns nothing for a CA-issued certificate,
  # which is exactly when the setting should be absent.
  local json
  json="$(secret_json sbx-exec-tls "$NS")"
  SBX_EXEC_CA="$(self_issued_crt "$json" sbx-exec-tls)"
  json=''
  if [[ -n "$SBX_EXEC_CA" ]]; then
    mkdir -p "$(dirname "$ca")"
    printf '%s\n' "$SBX_EXEC_CA" >"$ca"
  else
    rm -f "$ca"
  fi
}

# check_tls_secret: the --tls-secret (or saved SH_TLS_SECRET) must exist and be kubernetes.io/tls.
# Called from load_setup_inputs BEFORE moca-setup is applied, so a mistyped name is refused without
# ever being recorded -- a later re-run cannot inherit the mistake. A failed GET aborts, never reads
# as "absent" (secret_json's rule).
check_tls_secret() {
  [[ -n "$TLS_SECRET" ]] || return 0
  local json
  json="$(secret_json "$TLS_SECRET" "$NS")"
  [[ -n "$json" ]] || die "Secret $TLS_SECRET does not exist (or is unreadable): --tls-secret needs a preinstalled kubernetes.io/tls Secret"
  [[ "$(printf '%s' "$json" | jq -r '.type // empty')" == 'kubernetes.io/tls' ]] ||
    die "Secret $TLS_SECRET is not a kubernetes.io/tls Secret; the ghostunnel sidecar needs tls.crt and tls.key"
}

ensure_tls() {
  if [[ "$TARGET" == ocp-single ]]; then
    SUP_CA="$K8S_DIR/.generated/ocp-single/moca-supervisor-ca.crt"
    # A certificate source with no Routes was already refused in load_setup_inputs (which sees
    # the sticky domain, and refuses before moca-setup records anything); by here Routes are on.
    # Without them nothing serves a certificate, so an earlier run's CA file is stale.
    [[ -n "$ROUTE_DOMAIN" ]] || { rm -f "$SUP_CA"; return 0; }
    # The exec Route's certificate comes FIRST, before the supervisor's three certificate sources
    # and in particular before --tls-secret's `return 0`: it depends on the exec host alone, not on
    # the supervisor's, and the relay's tls-exec sidecar mounts sbx-exec-tls non-optionally
    # (overlays/ocp-sbx/exec-tls). A path that skipped it left deployment/sandbox-relay in
    # ContainerCreating and wait_ready failing on a 300s timeout that named nothing; on a re-run
    # whose Secret already existed it passed with SH_SANDBOX_EXEC_CA empty, so every client exec
    # failed the handshake instead. It returns at once unless the profile serves sandboxes.
    ensure_exec_tls
    # --tls-secret: a preinstalled certificate the sidecar references by name; no copy is made, so
    # an operator's Secret is never duplicated (and never rotated by a later self-signed default).
    if [[ -n "$TLS_SECRET" ]]; then
      check_tls_secret
      log "serving the supervisor Route with the preinstalled Secret $TLS_SECRET"
      refresh_supervisor_ca "$TLS_SECRET"
      return 0
    fi
    local host="moca.$ROUTE_DOMAIN"
    route_cert moca-supervisor-tls "$host" "$TLS_CERT" "$TLS_KEY" "$SUP_CA"
    [[ "$ROUTE_CERT_MADE" != self-signed ]] ||
      log "WARNING: no --tls-cert given, so the supervisor uses a SELF-SIGNED certificate for $host."
    refresh_supervisor_ca moca-supervisor-tls
    return 0
  fi
  [[ "$TARGET" == ocp ]] || return 0
  SUP_CA="$K8S_DIR/.generated/ocp/moca-supervisor-ca.crt"
  route_cert moca-supervisor-tls "$SUP_HOST" "$TLS_CERT" "$TLS_KEY" "$SUP_CA"
  [[ "$ROUTE_CERT_MADE" != self-signed ]] ||
    log "WARNING: no --tls-cert given, so the supervisor uses a SELF-SIGNED certificate for $SUP_HOST."
  refresh_supervisor_ca moca-supervisor-tls
  write_trust_file
  [[ -n "$P4_IDS" ]] || return 0
  route_cert moca-relay-tls "$RELAY_HOST" "$RELAY_TLS_CERT" "$RELAY_TLS_KEY" "$RELAY_CA"
  [[ "$ROUTE_CERT_MADE" != self-signed ]] ||
    log "no --relay-tls-cert given: the relay Route uses a SELF-SIGNED certificate for $RELAY_HOST; every P4 bundle carries it as relay-ca.crt"
  refresh_relay_ca
}

# self_issued_crt JSON NAME: the tls.crt of secret_json's output for Secret NAME when it is
# self-issued (subject == issuer: the self-signed one route_cert made, or an operator's own), else
# nothing. A certificate that chains to an issuer needs no file: mocactl keeps the system pool
# (NODE_EXTRA_CA_CERTS only adds), and an operator who uses a private issuer trusts it already. An
# unreadable one is said, not silently treated as issued: the supervisor cannot serve it either.
self_issued_crt() {
  local crt subject issuer
  crt="$(json_value "$1" tls.crt)"
  if [[ -n "$crt" ]] &&
    subject="$(printf '%s\n' "$crt" | openssl x509 -noout -subject_hash 2>/dev/null)" &&
    issuer="$(printf '%s\n' "$crt" | openssl x509 -noout -issuer_hash 2>/dev/null)"; then
    [[ "$subject" != "$issuer" ]] || printf '%s\n' "$crt"
    return 0
  fi
  log "WARNING: Secret $2 holds no readable certificate (tls.crt), so nothing carries it to the clients that must trust it: fix or delete the Secret and re-run"
}

# refresh_supervisor_ca SECRET: SUP_CA holds SECRET's certificate when it is self-issued, and is
# absent otherwise. Read back from the Secret on every run (#432), so the file -- and the trust
# line print_access shows -- is right whichever run, or checkout, created the certificate.
refresh_supervisor_ca() {
  local json crt
  json="$(secret_json "$1" "$NS")"
  crt="$(self_issued_crt "$json" "$1")"
  mkdir -p "$(dirname "$SUP_CA")"
  if [[ -n "$crt" ]]; then
    # $(...) dropped the final newline; without it write_trust_file would glue the ingress CA onto
    # this certificate's END line, and Node then ignores the whole NODE_EXTRA_CA_CERTS file.
    printf '%s\n' "$crt" >"$SUP_CA"
    chmod 644 "$SUP_CA"
  else
    rm -f "$SUP_CA"
  fi
}

# write_trust_file (ocp): TRUST_CA holds what mocactl must trust to reach both Routes -- SUP_CA (the
# supervisor's passthrough Route) and the cluster's default ingress CA, which signs the control
# plane's edge Route and is usually not publicly trusted either (#432). Reading the ingress CA is
# best effort: without it the file still serves the supervisor, and the run says what is missing.
write_trust_file() {
  local json='' bundle='' err
  err="$(mktemp)"
  if json="$(kc get configmap default-ingress-cert -n openshift-config-managed --ignore-not-found -o json 2>"$err")"; then
    bundle="$(cm_value "$json" ca-bundle.crt)"
    [[ -n "$bundle" ]] ||
      log "WARNING: openshift-config-managed/default-ingress-cert is missing or has no ca-bundle.crt, so $TRUST_CA lacks the ingress CA"
  else
    log "WARNING: could not read openshift-config-managed/default-ingress-cert, so $TRUST_CA lacks the ingress CA: $(head -c 300 "$err")"
  fi
  rm -f "$err"
  mkdir -p "$(dirname "$TRUST_CA")"
  {
    [[ ! -f "$SUP_CA" ]] || printf '%s\n' "$(cat "$SUP_CA")"
    [[ -z "$bundle" ]] || printf '%s\n' "$bundle"
  } >"$TRUST_CA"
  if [[ -s "$TRUST_CA" ]]; then chmod 644 "$TRUST_CA"; else rm -f "$TRUST_CA"; fi
}

# trust_line: what every mocactl user must export, printed on every run (#432), not only on the run
# that made the certificate. Nothing when there is nothing to trust.
trust_line() {
  if [[ "$TARGET" == ocp && -f "$TRUST_CA" ]]; then
    if [[ -f "$SUP_CA" ]]; then
      printf "The supervisor's certificate is SELF-SIGNED. Every mocactl user must trust it and the cluster's ingress CA, both in one file:\n"
    else
      printf "If mocactl does not trust the cluster's ingress certificate (the control plane Route), trust its CA:\n"
    fi
    printf '  export NODE_EXTRA_CA_CERTS=%s\n' "$TRUST_CA"
  elif [[ "$TARGET" == ocp-single && -n "$SUP_CA" && -f "$SUP_CA" ]]; then
    printf "The supervisor's certificate is SELF-SIGNED. Every mocactl user must trust it:\n"
    printf '  export NODE_EXTRA_CA_CERTS=%s\n' "$SUP_CA"
  fi
}

# The CA a P4 host must trust (spec §4.4), read back from moca-relay-tls on every run so it is right
# whichever checkout created the certificate: the certificate itself when it is self-issued (the
# self-signed one route_cert made), nothing when it is an operator's -- that chains to an issuer
# the host trusts system-wide, and the worker keeps the system pool (RELAY_CA_FILE only adds).
refresh_relay_ca() {
  local json crt subject issuer
  json="$(secret_json moca-relay-tls "$NS")"
  crt="$(json_value "$json" tls.crt)"
  [[ -n "$crt" ]] || die 'moca-relay-tls has no tls.crt: delete the Secret and re-run, or pass --relay-tls-cert'
  subject="$(printf '%s\n' "$crt" | openssl x509 -noout -subject_hash)" || die 'moca-relay-tls holds no readable certificate'
  issuer="$(printf '%s\n' "$crt" | openssl x509 -noout -issuer_hash)" || die 'moca-relay-tls holds no readable certificate'
  mkdir -p "$(dirname "$RELAY_CA")"
  if [[ "$subject" == "$issuer" ]]; then
    printf '%s\n' "$crt" >"$RELAY_CA"
    chmod 644 "$RELAY_CA"
  else
    rm -f "$RELAY_CA"
  fi
}

# One bundle per P4 ID (spec §4.5): what `setup-microvm.sh --remote` installs on that host. The
# token reaches worker.env through the builtin printf, never argv. A bundle whose ID is no longer
# listed is deleted, like its token.
write_p4_bundles() {
  [[ "$TARGET" == ocp ]] || return 0
  local json id tok dir d
  if [[ -d "$P4_BUNDLES" ]]; then
    for d in "$P4_BUNDLES"/*/; do
      [[ -d "$d" ]] || continue
      id="$(basename "$d")"
      case " $P4_IDS " in
      *" $id "*) ;;
      *) log "deleting the bundle of $id (no longer in SH_P4_SANDBOX_IDS)"; rm -rf "$d" ;;
      esac
    done
  fi
  [[ -n "$P4_IDS" ]] || return 0
  json="$(secret_json "$P4_TOKENS_SECRET" "$NS")"
  for id in $P4_IDS; do
    tok="$(json_value "$json" "$id")"
    [[ -n "$tok" ]] || die "$P4_TOKENS_SECRET has no token for $id"
    dir="$P4_BUNDLES/$id"
    (
      umask 077
      mkdir -p "$dir"
      chmod 700 "$P4_BUNDLES" "$dir"
      printf 'RELAY_ADDR=%s:443\nRELAY_TLS=true\nSANDBOX_ID=%s\nSANDBOX_TOKEN=%s\n' "$RELAY_HOST" "$id" "$tok" >"$dir/worker.env"
      chmod 600 "$dir/worker.env"
      if [[ -f "$RELAY_CA" ]]; then
        cp "$RELAY_CA" "$dir/relay-ca.crt"
        chmod 600 "$dir/relay-ca.crt"
      else
        rm -f "$dir/relay-ca.crt"
      fi
    )
    subshell_ok
  done
}

# Explicit non-root UIDs need nonroot-v2 (restricted-v2 does not reliably admit them).
# Granted BEFORE the apply, so no pod is rejected first.
grant_scc() {
  [[ "$TARGET" == ocp ]] || return 0
  local sa
  local sas='moca-supervisor sandbox-relay redis moca-control-plane'
  [[ "$WORKLOAD_SANDBOXES" != 1 ]] || sas="$sas moca-provisioner"
  for sa in $sas; do
    oc adm policy add-scc-to-user nonroot-v2 -z "$sa" -n "$NS" >/dev/null
  done
  oc adm policy add-scc-to-user nonroot-v2 -z moca-sandbox -n "$SBX_NS" >/dev/null
  # Workload sandboxes run the shared pool's UID 1001 under their own ServiceAccount.
  [[ "$WORKLOAD_SANDBOXES" != 1 ]] ||
    oc adm policy add-scc-to-user nonroot-v2 -z moca-workload-sandbox -n "$SBX_NS" >/dev/null
}

# image_entry FROM REF: a kustomize images: entry rewriting FROM to REF (tag or digest).
image_entry() {
  local from="$1" ref="$2" name tag=''
  if [[ "$ref" == *@* ]]; then
    # repo:tag@sha256:... -- the digest pins the image; a tag left in newName renders an invalid ref.
    name="${ref%@*}"
    [[ "${name##*/}" != *:* ]] || name="${name%:*}"
    printf '  - name: %s\n    newName: %s\n    digest: %s\n' "$from" "$name" "${ref#*@}"
    return 0
  fi
  name="$ref"
  if [[ "${ref##*/}" == *:* ]]; then
    name="${ref%:*}"
    tag="${ref##*:}"
  fi
  printf '  - name: %s\n    newName: %s\n' "$from" "$name"
  [[ -z "$tag" ]] || printf '    newTag: %s\n' "$tag"
}

# Per-run values go in a generated overlay on top of the checked-in one, so the checked-in
# manifests stay exactly what the manifest tests render. write_overlay DIR: main passes
# .generated/$TARGET; packages/supervisor/test/k8s/generated-overlay.test.ts passes a sibling at the
# same depth (.generated/test-ocp) to render this function's real output through kubectl kustomize.
write_overlay() {
  local cp_replicas=1
  if [[ -z "$(client_id)" && -z "$(oidc_issuer)" ]]; then
    cp_replicas=0
    log 'no SH_GITHUB_CLIENT_ID and no SH_OIDC_ISSUER (given or stored): the control plane is installed with 0 replicas (nobody can log in without one); re-run with either set'
  fi
  GEN_DIR="$1"
  mkdir -p "$GEN_DIR"
  # kind loads local `:local` images, whose IDs ensure_images read; elsewhere the cluster pulls by
  # ref, so there is no ID and these stay empty (the render is exactly the pre-image-ID one).
  local harness_ann='' sandbox_ann=''
  if is_kind; then
    harness_ann=", moca.dev/image-id: \"$HARNESS_IMAGE_ID\""
    sandbox_ann="moca.dev/image-id: \"$SANDBOX_IMAGE_ID\""
  fi
  {
    printf '# GENERATED by deploy/k8s/setup.sh on every run. Do not edit; gitignored.\n'
    printf 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - ../../overlays/%s\n' "$TARGET"
    # The components: block, each entry only when its feature is on; with none, no block at all.
    # P6.2 (spec §4.6): the relay's external path, only with P4 hosts. ocp-single's Routes (docs/operate/harness/kubernetes.md
    # §12.5), only when SH_ROUTE_DOMAIN opted in. Workload sandboxes (workload sandboxes spec §4),
    # only with SH_WORKLOAD_SANDBOXES=1, and on ocp their openshift-dns rule with them.
    local components=()
    [[ -z "$P4_IDS" ]] || components+=(../../overlays/ocp/p4-relay)
    [[ "$TARGET" != ocp-single || -z "$ROUTE_DOMAIN" ]] || components+=(../../overlays/ocp-single/routes)
    # The sandbox service on top of ocp-single (combined control plane spec §3): its own Route and
    # TLS sidecar for the exec path, the worker a template can name, and that worker's policies.
    ! serves_sbx || components+=("../../overlays/ocp-single/$PROFILE")
    [[ "$WORKLOAD_SANDBOXES" != 1 ]] || components+=(../../base/workload-sandboxes)
    [[ "$WORKLOAD_SANDBOXES" != 1 || "$TARGET" != ocp ]] || components+=(../../overlays/ocp/workload-sandboxes)
    # The relay's control listener (#338), only with SH_RELAY_RELEASE_CONTROL=1.
    [[ "$RELEASE_CONTROL" != 1 ]] || components+=(../../base/relay-release-control)
    # The file credential store (SH_CREDENTIAL_STORE=file), ocp-single only.
    [[ "$CREDENTIAL_STORE" != file ]] || components+=(../../overlays/ocp-single/file-credentials)
    if [[ ${#components[@]} -gt 0 ]]; then
      printf 'components:\n'
      printf '  - %s\n' "${components[@]}"
    fi
    printf 'patches:\n'
    # base/control-plane.yaml's pod template has no annotations, so "add" creates the map.
    printf '  - target: { kind: Deployment, name: moca-control-plane }\n    patch: |-\n      - { op: replace, path: /spec/replicas, value: %s }\n' "$cp_replicas"
    printf '      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/settings-hash: "%s"%s } }\n' "$SETTINGS_HASH" "$harness_ann"
    # The supervisor reads the tiers from moca-settings too (base/supervisor.yaml); roll it on a
    # change -- but on the CORE hash, which is moca-settings alone. It reads none of sbx-settings,
    # so the full hash would restart it whenever a template, quota or exec host changed: harmless,
    # but one rollout more than the change calls for, and the kind of churn an operator reads as
    # something having gone wrong. On a harness stack the two hashes are identical.
    # Its pod template has no annotations in any overlay either, ocp-single's supervisor entry below
    # patches only env, and ocp-single's routes component (and the --tls-secret volume patch) touch
    # only the containers and volumes, so this stays the one "add" of the map.
    printf '  - target: { kind: Deployment, name: moca-supervisor }\n    patch: |-\n      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/settings-hash: "%s"%s } }\n' "$CORE_SETTINGS_HASH" "$harness_ann"
    # The relay reads the sbx settings and the token keyset at start, so a change in either has to
    # roll it (SBX_RELAY_HASH). Only on a profile that serves sandboxes: a harness stack renders no
    # patch here, exactly as before this feature existed.
    ! serves_sbx ||
      printf '  - target: { kind: Deployment, name: sandbox-relay }\n    patch: |-\n      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/settings-hash: "%s" } }\n' "$SBX_RELAY_HASH"
    printf '  - target: { kind: StatefulSet, name: moca-sandbox }\n    patch: |-\n      - { op: replace, path: /spec/replicas, value: %s }\n' "$SH_SANDBOX_COUNT"
    # The sandboxes read SH_WORKSPACE_IDLE from moca-sandbox-settings at start (#338), so its value
    # on the pod template rolls them when it changes, as the settings hash does the control plane.
    # The sandbox pod template carries no annotations in the base or any overlay, so "add" creates
    # the map; on kind the loaded image's ID joins it.
    printf '      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/workspace-idle: "%s"%s } }\n' \
      "$WORKSPACE_IDLE" "${sandbox_ann:+, $sandbox_ann}"
    # The sbx worker reads SH_WORKSPACE_IDLE from the same ConfigMap (sbx-service/sbx-worker.yaml,
    # optional: true), so it needs the same stamp: otherwise a changed value rolls the shared pool
    # and leaves this Deployment on the old timeout until something else restarts it. Its template
    # carries no annotations either, so "add" creates the map; no image id, which is kind-only.
    ! serves_sbx ||
      printf '  - target: { kind: Deployment, name: sbx-worker }\n    patch: |-\n      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/workspace-idle: "%s" } }\n' "$WORKSPACE_IDLE"
    if is_kind; then
      # The relay's pod template carries no annotations on kind (its only one is ocp's p4-relay).
      printf '  - target: { kind: Deployment, name: sandbox-relay }\n    patch: |-\n      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/image-id: "%s" } }\n' "$HARNESS_IMAGE_ID"
    fi
    # The release bearer's digest (#338) on the two pods that read it at boot, so a rotated one rolls
    # both. A strategic merge, so it joins whatever annotations each template already has; after the
    # JSON patches above that create those maps, which would otherwise replace it.
    if [[ "$RELEASE_CONTROL" == 1 ]]; then
      local d
      for d in sandbox-relay moca-control-plane; do
        printf '  - patch: |-\n      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: %s, namespace: moca }\n' "$d"
        printf '      spec: { template: { metadata: { annotations: { moca.dev/release-token-hash: "%s" } } } }\n' "$RELEASE_TOKEN_HASH"
      done
    fi
    # Workload sandboxes (the component's objects, which no base or target transformer reaches):
    # the namespace's pod quota, the shared pool plus 32 workload sandboxes so it never refuses the
    # shared pool; the provisioner's egress, the API server's addresses (kube_api_egress); and on
    # kind, the same image IDs as the shared pool and relay, so a rebuilt image rolls the
    # provisioner and reaches workload sandboxes created after it.
    # The workload PVCs' StorageClasses (workload_storage_classes): the provisioner's and workers'
    # MOCA_WORKLOAD_STORAGE_CLASSES, the admission policy's allowlist as CEL lists, and zero storage
    # in the quota for every other class of the cluster.
    if [[ "$WORKLOAD_SANDBOXES" == 1 ]]; then
      local classes_csv="${WORKLOAD_CLASSES// /,}" cel_all cel_rwx c
      cel_all="$(for c in $WORKLOAD_CLASSES; do printf "'%s'," "${c%:*}"; done)"
      cel_rwx="$(for c in $WORKLOAD_CLASSES; do [[ "$c" != *:rwx ]] || printf "'%s'," "${c%:*}"; done)"
      printf '  - target: { kind: ResourceQuota, name: moca-sandbox }\n    patch: |-\n      - { op: replace, path: /spec/hard/pods, value: "%s" }\n' "$((SH_SANDBOX_COUNT + 32))"
      for c in $OTHER_CLASSES; do
        printf '      - { op: add, path: /spec/hard/%s.storageclass.storage.k8s.io~1requests.storage, value: "0" }\n' "$c"
      done
      printf '  - target: { kind: ValidatingAdmissionPolicy, name: moca-provisioner }\n    patch: |-\n'
      printf '      - { op: test, path: /spec/variables/7/name, value: storageClasses }\n'
      printf '      - { op: replace, path: /spec/variables/7/expression, value: "[%s]" }\n' "${cel_all%,}"
      printf '      - { op: test, path: /spec/variables/8/name, value: rwxClasses }\n'
      printf '      - { op: replace, path: /spec/variables/8/expression, value: "[%s]" }\n' "${cel_rwx%,}"
      for c in moca-provisioner:provisioner moca-supervisor:supervisor; do
        printf '  - target: { kind: Deployment, name: %s }\n    patch: |-\n' "${c%:*}"
        printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: %s }\n' "${c%:*}"
        printf '      spec:\n        template:\n          spec:\n            containers:\n              - name: %s\n                env:\n' "${c#*:}"
        printf '                  - { name: MOCA_WORKLOAD_STORAGE_CLASSES, value: "%s" }\n' "$classes_csv"
      done
      printf '  - target: { kind: NetworkPolicy, name: moca-provisioner }\n    patch: |-\n      - { op: replace, path: /spec/egress, value: %s }\n' "$KUBE_API_EGRESS"
      # moca-provisioner's Redis user (ensure_redis_secret): Redis reads redis.conf only at start,
      # so the user's hash on its pod template rolls it when the user is added or its password
      # changes, and the annotation's going rolls it when the feature is turned off. Redis's pod
      # template carries no annotations in the base or any overlay, so "add" creates the map.
      printf '  - target: { kind: StatefulSet, name: redis }\n    patch: |-\n      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/redis-acl-hash: "%s" } }\n' "$REDIS_ACL_HASH"
      if is_kind; then
        printf '  - target: { kind: Deployment, name: moca-provisioner }\n    patch: |-\n      - { op: add, path: /spec/template/metadata/annotations, value: { moca.dev/image-id: "%s" } }\n' "$HARNESS_IMAGE_ID"
        printf '  - target: { kind: PodTemplate, name: moca-workload-sandbox }\n    patch: |-\n      - { op: add, path: /template/metadata/annotations, value: { %s } }\n' "$sandbox_ann"
      fi
    fi
    # SH_SANDBOX_EGRESS_EXCEPT (#446): appended to the sandbox internet rule's except list, which is
    # egress[1] in the base and in ocp-single's patch-policies.yaml. The test op makes kustomize
    # fail loudly, rather than patch the wrong rule, if that ever moves.
    # Workload sandboxes get the shared pool's egress, exceptions included.
    if [[ -n "$EGRESS_EXCEPT" ]]; then
      local cidr policy policies=moca-sandbox
      [[ "$WORKLOAD_SANDBOXES" != 1 ]] || policies="$policies moca-workload-sandbox"
      # And the sbx worker, whose own policy carries the same egress[1] rule by design
      # (overlays/ocp-single/sbx-service/network-policy.yaml says so). An operator who blocks a
      # range means every sandbox: without this the shared pool is blocked and every sbx sandbox
      # reaches it, which is the inconsistency the workload-sandbox line above exists to prevent.
      ! serves_sbx || policies="$policies sbx-worker"
      for policy in $policies; do
        printf '  - target: { kind: NetworkPolicy, name: %s }\n    patch: |-\n' "$policy"
        printf '      - { op: test, path: /spec/egress/1/to/0/ipBlock/cidr, value: 0.0.0.0/0 }\n'
        for cidr in $EGRESS_EXCEPT; do
          printf '      - { op: add, path: /spec/egress/1/to/0/ipBlock/except/-, value: %s }\n' "$cidr"
        done
      done
    fi
    if [[ "$TARGET" == ocp ]]; then
      printf '  - target: { kind: Route, name: moca }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$SUP_HOST"
      printf '  - target: { kind: Route, name: moca-control-plane }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$CP_HOST"
      [[ -z "$P4_IDS" ]] ||
        printf '  - target: { kind: Route, name: moca-relay }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$RELAY_HOST"
      if [[ -n "$IMAGE$SANDBOX_IMAGE$REDIS_IMAGE" ]]; then
        printf 'images:\n'
        [[ -z "$IMAGE" ]] || image_entry ghcr.io/rossoctl/moca "$IMAGE"
        [[ -z "$SANDBOX_IMAGE" ]] || image_entry ghcr.io/rossoctl/moca-remote-worker "$SANDBOX_IMAGE"
        # The base names Valkey; an override renames that image, so the StatefulSet is untouched.
        [[ -z "$REDIS_IMAGE" ]] || image_entry docker.io/valkey/valkey "$REDIS_IMAGE"
      fi
    fi
    if [[ "$TARGET" == ocp-single ]]; then
      if [[ "$NS" != moca-single ]]; then
        # The env strings the overlay hard-coded against its moca-single placeholder
        # ("...moca-single.svc" hostnames, the credential and sandbox namespace settings):
        # strategic-merge patches, which replace an env var by name without touching the rest of
        # the list. They belong under patches:, so they come before the namespace: key below.
        printf '  - target: { kind: Deployment, name: moca-supervisor }\n'
        printf '    patch: |-\n'
        printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: moca-supervisor }\n'
        printf '      spec:\n        template:\n          spec:\n            containers:\n              - name: supervisor\n                env:\n'
        printf '                  - { name: SH_RELAY_ADDR, value: "sandbox-relay-exec.%s.svc:9444" }\n' "$NS"
        printf '                  - { name: SH_CONTROL_PLANE_URL, value: "http://moca-control-plane.%s.svc:8080" }\n' "$NS"
        printf '  - target: { kind: Deployment, name: moca-control-plane }\n'
        printf '    patch: |-\n'
        printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: moca-control-plane }\n'
        printf '      spec:\n        template:\n          spec:\n            containers:\n              - name: control-plane\n                env:\n'
        printf '                  - { name: SH_CREDENTIAL_NAMESPACE, value: "%s" }\n' "$NS"
        printf '                  - { name: SH_SANDBOX_NAMESPACE, value: "%s" }\n' "$NS"
        printf '  - target: { kind: StatefulSet, name: moca-sandbox }\n'
        printf '    patch: |-\n'
        printf '      apiVersion: apps/v1\n      kind: StatefulSet\n      metadata: { name: moca-sandbox }\n'
        printf '      spec:\n        template:\n          spec:\n            containers:\n              - name: sandbox\n                env:\n'
        printf '                  - { name: RELAY_ADDR, value: "sandbox-relay-attach.%s.svc:9443" }\n' "$NS"
        # The combined profile's worker carries the same hard-coded address, and for the same
        # reason: the component is buildable on its own against the moca-single placeholder.
        if serves_sbx; then
          printf '  - target: { kind: Deployment, name: sbx-worker }\n'
          printf '    patch: |-\n'
          printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: sbx-worker }\n'
          printf '      spec:\n        template:\n          spec:\n            containers:\n              - name: sandbox\n                env:\n'
          printf '                  - { name: RELAY_ADDR, value: "sandbox-relay-attach.%s.svc:9443" }\n' "$NS"
        fi
      fi
      # ocp-single's Routes (docs/operate/harness/kubernetes-openshift.md#routes-sh_route_domain): the component's placeholder hosts, replaced with the
      # domain SH_ROUTE_DOMAIN gave; and with --tls-secret, the sidecar's volume points at the
      # preinstalled Secret by name instead of the moca-supervisor-tls the other two TLS sources
      # write (a strategic-merge patch on the volume by name; the material is never copied). Like
      # the env-string patches above, these belong under patches:, before the namespace: key.
      if [[ -n "$ROUTE_DOMAIN" ]]; then
        printf '  - target: { kind: Route, name: moca }\n    patch: |-\n      - { op: replace, path: /spec/host, value: moca.%s }\n' "$ROUTE_DOMAIN"
        printf '  - target: { kind: Route, name: moca-control-plane }\n    patch: |-\n      - { op: replace, path: /spec/host, value: moca-control-plane.%s }\n' "$ROUTE_DOMAIN"
        # The exec Route's host, as the two above (the component ships a placeholder).
        ! serves_sbx ||
          printf '  - target: { kind: Route, name: sbx-exec }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$SBX_EXEC_HOST"
        if [[ -n "$TLS_SECRET" && "$TLS_SECRET" != moca-supervisor-tls ]]; then
          printf '  - target: { kind: Deployment, name: moca-supervisor }\n'
          printf '    patch: |-\n'
          printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: moca-supervisor }\n'
          printf '      spec:\n        template:\n          spec:\n            volumes:\n              - name: tls\n                secret:\n                  secretName: %s\n' "$TLS_SECRET"
        fi
      fi
      # The namespace, as a transformer on the generated overlay: every object, every Service DNS
      # name the transformer rewrites, and the RoleBinding's subjects follow it. The checked-in
      # overlay builds against the moca-single placeholder, so with the default the env-string
      # patches above are skipped (the overlay already carries the right strings).
      printf 'namespace: %s\n' "$NS"
      if [[ -n "$IMAGE$SANDBOX_IMAGE$REDIS_IMAGE" ]]; then
        printf 'images:\n'
        [[ -z "$IMAGE" ]] || image_entry ghcr.io/rossoctl/moca "$IMAGE"
        [[ -z "$SANDBOX_IMAGE" ]] || image_entry ghcr.io/rossoctl/moca-remote-worker "$SANDBOX_IMAGE"
        # The base names Valkey; an override renames that image, so the StatefulSet is untouched.
        [[ -z "$REDIS_IMAGE" ]] || image_entry docker.io/valkey/valkey "$REDIS_IMAGE"
      fi
    fi
    # The component's images are the base's (ghcr.io/rossoctl/...:latest); on kind they become the
    # loaded dev.local tags here, as overlays/kind does for the base. ocp's images: above already
    # covers them.
    if is_kind && [[ "$WORKLOAD_SANDBOXES" == 1 || -n "$REDIS_IMAGE" ]]; then
      printf 'images:\n'
      if [[ "$WORKLOAD_SANDBOXES" == 1 ]]; then
        image_entry ghcr.io/rossoctl/moca "$LOCAL_HARNESS"
        image_entry ghcr.io/rossoctl/moca-remote-worker "$LOCAL_SANDBOX"
      fi
      [[ -z "$REDIS_IMAGE" ]] || image_entry docker.io/valkey/valkey "$REDIS_IMAGE"
    fi
  } >"$GEN_DIR/kustomization.yaml"
}

# Removing the hand patch (see hand_patched_catalog_hosts for what it is): the manifests apply
# that env entry as a configMapKeyRef, and server-side apply never declares `value`, so the
# literal survives the merge and the API server rejects the Deployment ("may not be specified
# when `value` is not empty"). Strip it before the apply; write_settings has already carried its
# value into moca-settings by here. An entry that is already valueFrom (a stack this script
# applied) is left alone, or every re-run would roll the control plane for nothing.
strip_catalog_hosts_env() {
  local json
  json="$(deployment_json)"
  [[ -n "$json" ]] || return 0
  printf '%s' "$json" | jq -e '
    [.spec.template.spec.containers[]? | select(.name == "control-plane")
      | .env[]? | select(.name == "SH_MODEL_CATALOG_HOSTS" and has("value"))] | length != 0' \
    >/dev/null || return 0
  log 'removing the hand-patched SH_MODEL_CATALOG_HOSTS env from deployment/moca-control-plane (the allow-list now lives in moca-settings)'
  kc set env deployment/moca-control-plane -c control-plane -n "$NS" SH_MODEL_CATALOG_HOSTS- >/dev/null
}

apply_stack() {
  kc apply -k "$GEN_DIR" >/dev/null
}

# Redis's PVC binds only through a default StorageClass. Kind has one; some OpenShift clusters do not,
# and then redis-0 sits Pending and wait_ready times out with no hint why.
warn_storage_class() {
  # Advisory only (listing StorageClasses is cluster-scoped and may be denied), but a failed read is
  # reported as one, never as "no default".
  local json n
  if ! json="$(kc get storageclass -o json)"; then
    log 'WARNING: could not list StorageClasses; if redis-0 stays Pending, check that one is the default'
    return 0
  fi
  n="$(printf '%s' "$json" |
    jq '[.items[] | select(.metadata.annotations["storageclass.kubernetes.io/is-default-class"] == "true")] | length')"
  [[ "$n" != 0 ]] ||
    log 'WARNING: the cluster has no default StorageClass, so the Redis PVC cannot bind and redis-0 will stay Pending: mark one default (storageclass.kubernetes.io/is-default-class=true)'
}

wait_ready() {
  local w
  for w in statefulset/redis deployment/sandbox-relay deployment/moca-supervisor; do
    kc rollout status "$w" -n "$NS" --timeout=300s
  done
  { [[ -z "$(client_id)" ]] && [[ -z "$(oidc_issuer)" ]]; } || kc rollout status deployment/moca-control-plane -n "$NS" --timeout=300s
  ! serves_sbx || kc rollout status deployment/sbx-worker -n "$NS" --timeout=300s
  [[ "$SH_SANDBOX_COUNT" == 0 ]] || kc rollout status statefulset/moca-sandbox -n "$SBX_NS" --timeout=300s
  [[ "$WORKLOAD_SANDBOXES" != 1 ]] || kc rollout status deployment/moca-provisioner -n "$NS" --timeout=300s
}

# The install is not done until the relay has mirrored every sandbox into sh:sandbox:records -- that
# is what the supervisor leases from. redis-cli authenticates from the container's REDISCLI_AUTH.
wait_records() {
  if [[ "$SH_SANDBOX_COUNT" == 0 ]]; then
    log 'SH_SANDBOX_COUNT=0: no container sandboxes to wait for'
    return 0
  fi
  local n waited=0
  while :; do
    n="$(kc exec -n "$NS" redis-0 -- sh -c 'redis-cli HLEN sh:sandbox:records' 2>/dev/null | tr -dc '0-9' || true)"
    [[ "${n:-0}" -lt "$SH_SANDBOX_COUNT" ]] || break
    [[ "$waited" -lt "$SH_WAIT_SECONDS" ]] ||
      die "only ${n:-0} of $SH_SANDBOX_COUNT sandboxes attached to the relay after ${SH_WAIT_SECONDS}s: see 'kubectl -n $NS logs deployment/sandbox-relay' and 'kubectl -n $SBX_NS logs statefulset/moca-sandbox'"
    sleep 2
    waited=$((waited + 2))
  done
  log "$n sandbox(es) attached to the relay"
}

# The sandbox service is not usable until the worker has ATTACHED to the relay: a Ready pod has
# only started dialing. Until the record lands, `sbx run` fails with `no live worker for sandbox
# '$SBX_WORKER_ID'` -- which reads as a broken stack, so the install waits for it here rather than
# reporting success a few seconds early. wait_records does the same for the shared pool.
wait_sbx_attached() {
  serves_sbx || return 0
  local n waited=0
  while :; do
    n="$(kc exec -n "$NS" redis-0 -- sh -c "redis-cli HEXISTS sh:sandbox:records $SBX_WORKER_ID" 2>/dev/null | tr -dc '0-9' || true)"
    [[ "${n:-0}" != 1 ]] || break
    [[ "$waited" -lt "$SH_WAIT_SECONDS" ]] ||
      die "the sandbox worker did not attach to the relay within ${SH_WAIT_SECONDS}s: see 'kubectl -n $NS logs deployment/sbx-worker' (a repeated 'dial tcp ...:9443: i/o timeout' there is a NetworkPolicy denying the attach) and 'kubectl -n $NS logs deployment/sandbox-relay'"
    sleep 2
    waited=$((waited + 2))
  done
  log "the sandbox worker $SBX_WORKER_ID attached to the relay"
}

print_access() {
  # The local port of the supervisor's port-forward: honor SH_PUBLIC_HARNESS_URL's port when given.
  local sup_port=8080
  [[ "$(public_harness_url)" =~ :([0-9]+)/?$ ]] && sup_port="${BASH_REMATCH[1]}"
  if is_kind; then
    cat >&2 <<EOF
P6 is up on kind (context $KIND_CONTEXT). Reach it with two port-forwards:
  kubectl --context $KIND_CONTEXT -n $NS port-forward svc/moca-supervisor $sup_port:8080
  kubectl --context $KIND_CONTEXT -n $NS port-forward svc/moca-control-plane 8090:8080
then:  mocactl --control-plane-url http://127.0.0.1:8090 login
EOF
  elif [[ "$TARGET" == ocp-single ]]; then
    if [[ -n "$ROUTE_DOMAIN" ]]; then
      printf 'P6 is up on OpenShift, namespace %s (single-namespace dev/test target), served by Routes:\n' "$NS" >&2
      # The sandbox profile holds the supervisor at 0 replicas, so naming its Route here would send
      # the operator at a host nothing answers on.
      [[ "$PROFILE" == sandbox ]] ||
        printf '  harness:        https://moca.%s   (TLS passthrough to the supervisor'"'"'s L4 sidecar)\n' "$ROUTE_DOMAIN" >&2
      printf '  control plane:  https://moca-control-plane.%s\n' "$ROUTE_DOMAIN" >&2
      if serves_sbx; then
        printf '  sandbox exec:   https://%s   (TLS passthrough to the relay'"'"'s exec sidecar; sbx clients get it from the control plane)\n' "$SBX_EXEC_HOST" >&2
        # The PEM on disk is for everything that is NOT an sbx client -- curl --cacert, a browser,
        # NODE_EXTRA_CA_CERTS -- since those have no bundle to read it from.
        [[ -z "$SBX_EXEC_CA" ]] ||
          printf '                  self-signed: its PEM is %s (curl --cacert, NODE_EXTRA_CA_CERTS)\n' \
            "$K8S_DIR/.generated/ocp-single/sbx-exec-ca.crt" >&2
      fi
      printf 'then:  mocactl --control-plane-url https://moca-control-plane.%s login\n' "$ROUTE_DOMAIN" >&2
      if serves_sbx; then
        printf '  sbx:   mocactl sbx login --control-plane-url https://moca-control-plane.%s' "$ROUTE_DOMAIN" >&2
        [[ "$SBX_TEST_USERS_ENROLLED" != true ]] || printf ' --test-user 1' >&2
        printf '\n         mocactl sbx up --template default --name s1 && mocactl sbx run --sandbox s1 -- uname -a\n' >&2
      fi
      trust_line >&2
    else
      cat >&2 <<EOF
P6 is up on OpenShift, namespace $NS (single-namespace dev/test target; no Routes). Reach it by port-forward:
  kubectl -n $NS port-forward svc/moca-supervisor $sup_port:8080
  kubectl -n $NS port-forward svc/moca-control-plane 8090:8080
then:  mocactl --control-plane-url http://127.0.0.1:8090 login
EOF
    fi
  else
    cat >&2 <<EOF
P6 is up on OpenShift.
  harness:        https://$SUP_HOST   (TLS passthrough to the supervisor's L4 sidecar)
  control plane:  https://$CP_HOST
then:  mocactl --control-plane-url https://$CP_HOST login
EOF
    trust_line >&2
    if [[ -n "$P4_IDS" ]]; then
      local id dir
      printf 'P4 hosts attach to https://%s (the relay, TLS passthrough). One bundle each -- it holds\n' "$RELAY_HOST" >&2
      printf "that host's relay token, so copy it straight to the host, install it, then delete the copy:\n" >&2
      for id in $P4_IDS; do
        dir="$P4_BUNDLES/$id"
        printf '  %s:  %s\n' "$id" "$dir" >&2
        printf '    ssh <kvm-host> rm -r moca-p4-%s   (an earlier copy, if any: scp -r would nest into it)\n' "$id" >&2
        printf '    scp -r %s <kvm-host>:moca-p4-%s\n' "$dir" "$id" >&2
        printf '    on <kvm-host>, from a moca checkout:  sudo deploy/microvm/setup-microvm.sh --remote ~/moca-p4-%s\n' "$id" >&2
      done
    fi
  fi
}

# The base's Valkey reference, repository:tag@digest, as base/kustomization.yaml pins it.
valkey_base_ref() {
  awk '/name: docker.io\/valkey\/valkey/ { v = 1; next }
    v && /newTag:/ { tag = $2 } v && /digest:/ { dig = $2; v = 0 }
    END { if (tag != "" && dig != "") print "docker.io/valkey/valkey:" tag "@" dig }' "$K8S_DIR/base/kustomization.yaml"
}

# Without SH_REDIS_IMAGE the base runs Valkey 9, which cannot read RDB format 12 (what Redis 7.4
# writes): a namespace whose redis StatefulSet runs another image would crash-loop redis-0 once
# switched, and the run would time out in wait_ready with the stack down (#811's deploy/k8s twin).
# So that is refused, before anything is applied; a fresh namespace (no StatefulSet) and one
# already on Valkey pass. Mirrors deploy/sbx/setup.sh's check_redis_image.
check_redis_image() {
  [[ -z "$REDIS_IMAGE" ]] || return 0
  local json image repo claim
  # Captured first (errexit): a failing get must not read as "no StatefulSet".
  json="$(kc get statefulset redis -n "$NS" --ignore-not-found -o json)"
  if [[ -z "$json" ]]; then
    # No StatefulSet is a fresh namespace only if its claim is gone too. One left behind (the
    # StatefulSet deleted without it, as half of the "start empty" advice below, or an uninstall
    # that kept the PVC) is adopted by the new pod, and nothing here can tell its data's format.
    claim="$(kc get pvc data-redis-0 -n "$NS" --ignore-not-found -o name)"
    [[ -n "$claim" ]] || return 0
    die "PVC data-redis-0 in $NS has no StatefulSet redis, so the image that wrote its data is unknown, and the new Valkey 9 pod would adopt it: data from Redis 7.4 (RDB format 12) crash-loops redis-0. Either set SH_REDIS_IMAGE to the image that wrote it, digest-pinned, on every run (if it was this script's own Valkey, $(valkey_base_ref)), or start Redis empty: kubectl -n $NS delete pvc data-redis-0 (every session and login is lost)"
  fi
  image="$(jq -r '(.spec.template.spec.containers // []) | (map(select(.name == "redis")) + .)[0].image // empty' <<<"$json")"
  [[ -n "$image" ]] || die "could not read the image of StatefulSet redis in $NS"
  repo="${image%%@*}"
  [[ "${repo##*/}" != *:* ]] || repo="${repo%:*}"
  # Valkey by its last two path segments, not a substring: .../valkey/valkey on any registry, or
  # Docker Hub's library image (valkey). A look-alike such as notvalkey/valkey is not Valkey.
  local owner="${repo%/*}"
  owner="${owner##*/}"
  [[ "${repo##*/}" != valkey || "$owner" != valkey ]] || return 0
  # The image to keep, ready to paste when it is already digest-pinned; otherwise assembled from the
  # repository and the pod's digest (imageID is a bare sha256:... on some runtimes).
  local keep="SH_REDIS_IMAGE=$image"
  [[ "$image" == *@sha256:* ]] ||
    keep="SH_REDIS_IMAGE=$repo@sha256:<digest> (the digest: kubectl -n $NS get pod redis-0 -o jsonpath='{.status.containerStatuses[0].imageID}', its sha256: part)"
  die "StatefulSet redis in $NS runs $image, not Valkey, and Valkey 9 (the default without SH_REDIS_IMAGE) cannot read the RDB format 12 Redis 7.4 writes: redis-0 would crash-loop. Either keep it, digest-pinned, on every run: $keep; or start Redis empty on Valkey: kubectl -n $NS delete statefulset redis && kubectl -n $NS delete pvc data-redis-0 (every session and login is lost)"
}

main() {
  parse_args "$@"
  resolve_namespaces
  preflight
  ensure_images
  ensure_namespaces
  load_setup_inputs
  check_redis_image
  ensure_secrets
  [[ "$TARGET" != ocp ]] || route_hosts
  ensure_tls
  write_p4_bundles
  write_settings
  ensure_mock_model
  grant_scc
  write_overlay "$K8S_DIR/.generated/$TARGET"
  warn_storage_class
  strip_catalog_hosts_env
  apply_stack
  wait_ready
  wait_records
  wait_sbx_attached
  print_access
}

[[ "${SH_SOURCE_ONLY:-}" == 1 ]] || main "$@"
