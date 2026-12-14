---
title: Install on OpenShift
description: Install Moca Harness on OpenShift with cluster rights (--target ocp) or inside one namespace you can edit (--target ocp-single), verify it, and tear it down.
sidebar_position: 7
---

# Install on OpenShift

> **Preview.** Moca Harness on Kubernetes is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](kubernetes.md#limits).

Use this page to install Moca Harness on an OpenShift 4.x cluster. There are two targets:

- **`--target ocp`**, when you can create namespaces and grant SCCs. Users reach the stack over two
  Routes. This is also the only target that can [add microVM hosts](kubernetes-microvm-hosts.md).
- **`--target ocp-single`**, when you can edit one namespace and nothing else. Everything runs in
  that namespace, reached by `port-forward` or by Routes on a domain you give.

What runs, and how it is isolated, is in [Kubernetes and OpenShift](kubernetes.md).

## Install with cluster rights (`ocp`)

### Before you start

You need:

- an OpenShift 4.x cluster where you can grant SCCs (cluster-admin or equivalent), and `oc login`
  done;
- `oc`, `kubectl`, `jq` and `openssl`;
- a harness image the cluster can pull. The default is `ghcr.io/rossoctl/moca:latest`; pass your own
  with `--image` and `--sandbox-image`;
- a GitHub OAuth app with **Enable Device Flow** ticked
  ([The GitHub OAuth app](single-vm.md#the-github-oauth-app)), or an [OIDC provider](../oidc-login.md);
- optionally, a certificate and key valid for the supervisor Route's host,
  `moca-moca.<apps domain>`;
- access from the cluster to `docker.io`, for ghostunnel and `valkey/valkey:9-alpine`;
- a default StorageClass, for the Redis PVC.

Most settings are environment variables with an `SH_` prefix. The prefix comes from Moca's former
name, serverless-harness; these are Moca's current settings.

### Bring it up

```bash
export LOG_DIR=/tmp/moca; mkdir -p "$LOG_DIR"
SH_GITHUB_CLIENT_ID=<client id> \
  deploy/k8s/setup.sh --target ocp --image <registry>/moca:<tag> \
  >"$LOG_DIR/setup.log" 2>&1; echo "EXIT:$?"
tail -6 "$LOG_DIR/setup.log"
```

With a certificate of your own, add `--tls-cert <fullchain.pem> --tls-key <key.pem>`.

`setup.sh --target ocp` checks `oc whoami` and prints the target context. It reads the apps domain
from `ingresses.config/cluster`, grants `nonroot-v2` to each ServiceAccount before the apply, and
sets two Route hosts:

- `moca-moca.<apps domain>`: the supervisor, TLS passthrough to a ghostunnel sidecar
  ([The front door is L4](kubernetes.md#the-front-door-is-l4));
- `moca-control-plane-moca.<apps domain>`: the control plane, edge TLS.

**Look for:** `EXIT:0`, `N sandbox(es) attached to the relay`, and the two Route URLs.

**Without `--tls-cert`,** `setup.sh` generates a self-signed certificate for the supervisor host
(valid 825 days) and prints a warning. Every run then writes a CA file for `mocactl` users and prints
the line they need:

```
export NODE_EXTRA_CA_CERTS=<checkout>/deploy/k8s/.generated/ocp/moca-ca.crt
```

`moca-ca.crt` holds the supervisor's certificate when it is self-issued, and the cluster's default
ingress CA (`ca-bundle.crt` of `openshift-config-managed/default-ingress-cert`), which signs the
control plane's edge Route and is often not publicly trusted either. Both are read back from the
cluster on every run, so a re-run, or a run from a second checkout, rebuilds the file. With an issued
`--tls-cert`, the file holds only the ingress CA. Copy the file to each user's laptop.

**If `redis-0` is never created,** look for an SCC refusal:

```bash
kubectl -n moca get events | grep -i 'security context constraint'
```

`unable to validate against any security context constraint` means the explicit Redis UID 999 (or
its fsGroup 1000) is refused, even with `nonroot-v2`. Add this patch to `overlays/ocp`, so
restricted-v2 assigns the UID and the fsGroup from the namespace's range, then re-run `setup.sh`:

```yaml
# overlays/ocp/kustomization.yaml, under patches:
- target: { kind: StatefulSet, name: redis }
  patch: |-
    - { op: remove, path: /spec/template/spec/securityContext/runAsUser }
    - { op: remove, path: /spec/template/spec/securityContext/runAsGroup }
    - { op: remove, path: /spec/template/spec/securityContext/fsGroup }
```

Remove all three. If you keep `fsGroup: 1000`, restricted-v2 refuses it, `nonroot-v2` admits the pod
with no UID, and the image runs as root: `redis-0` stays in `CreateContainerConfigError`, with
`container has runAsNonRoot and image will run as root` in `kubectl -n moca describe pod redis-0`.

### Log in

On each user's laptop:

```bash
export NODE_EXTRA_CA_CERTS=<the CA file>
export SH_CONTROL_PLANE_URL=https://moca-control-plane-moca.<apps domain>
mocactl login
mocactl doctor
```

Look for `logged in as <GitHub name>` and every `doctor` check green. The device flow approves for
whichever GitHub account the browser is signed into. To onboard users and give each their own
inference credential, see [Manage multi-user sessions](multi-user.md).

### Verify

Run the live smoke with a real model. Put the token in the environment from a password manager,
never typed on a command line:

```bash
export SMOKE_MODEL_TOKEN="$(<your password manager's CLI>)"
K8S_LIVE_SMOKE=1 SMOKE_MODEL_URL=https://api.anthropic.com SMOKE_MODEL_KIND=api-key \
  deploy/k8s/smoke.sh --target ocp 2>&1 | tee "$LOG_DIR/smoke.log"
unset SMOKE_MODEL_TOKEN
```

`SMOKE_MODEL_KIND` is `api-key` for an Anthropic API key and `bearer` (the default) for a gateway
token. The smoke reaches the stack by `port-forward`.

**Look for:** `FAIL=0`, and the isolation claim reporting `kube API ... BLOCKED`. The smoke deletes
the supervisor pod and `redis-0` on purpose, to prove drain and persistence, so run it before users
start work. It leaves a credential `smoke-inference` and some sessions under the subject `smoke:1`;
[Tear it down](#tear-it-down) removes them.

**Check two things Kind cannot prove,** because OVN-Kubernetes behaves differently from kindnet:

- **Probes.** If the supervisor or control plane never becomes Ready and
  `kubectl -n moca describe pod` shows probe timeouts, apply the
  [node-CIDR fallback](kubernetes-troubleshooting.md#kubelet-probes-and-the-node-cidr-fallback).
- **The kube API and the kubelet from a sandbox.** Probe the API server's endpoint address and a
  node's kubelet port directly:

  ```bash
  kubectl get endpoints kubernetes -n default -o jsonpath='{.subsets[0].addresses[0].ip}'; echo
  kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}'; echo
  for t in <apiserver ip>:6443 <node ip>:10250; do
    kubectl -n moca-sandbox exec moca-sandbox-0 -c sandbox -- bash -c \
      'timeout 3 bash -c "</dev/tcp/${0%:*}/${0#*:}" 2>/dev/null && echo "$0 OPEN" || echo "$0 BLOCKED"' "$t"
  done
  ```

  Both must be `BLOCKED`. If the node address is `OPEN`, your node network is publicly routable: add
  it with [`SH_SANDBOX_EGRESS_EXCEPT`](kubernetes.md#isolation).

**Check that the router keeps connections one to one.** The passthrough Route must hand the
supervisor exactly one connection per client connection
([The front door is L4](kubernetes.md#the-front-door-is-l4)). Stop any `port-forward` to the
supervisor first, because its connections count too. While two users' turns run at once, count the
established connections inside the supervisor pod, on 8443 (from the router) and on 8080 (from the
sidecar):

```bash
kubectl -n moca exec deploy/moca-supervisor -c supervisor -- awk \
  '$4 == "01" { split($2, a, ":"); if (a[2] == "20FB") s++; if (a[2] == "1F90") d++ }
   END { print "8443:", s + 0, "8080:", d + 0 }' /proc/net/tcp /proc/net/tcp6
```

Look for the two numbers equal, and at least as many as the clients connected. A router that pooled
connections would show fewer 8443 connections than clients. Take two readings a few seconds apart,
since probe and keep-alive connections come and go. If the counts are not one to one, expose the
sidecar's port with an L4 `LoadBalancer` Service instead of the Route.

You can also compare the supervisor's `handoffs` counter, before and after, with the connections
your clients opened:

```bash
kubectl -n moca exec deploy/moca-supervisor -c supervisor -- wget -qO- 127.0.0.1:8081/metrics |
  jq '.counters | {handoffs, handoff_retries, handoff_failures, over_admission}'
```

`handoffs` counts one per connection served. A request refused with 429 is served without a hand-off,
so compare only a run with no 429s.

## Install in one namespace (`ocp-single`)

`--target ocp-single` is for a developer or test namespace on a shared OpenShift cluster, where you
have **edit rights in one namespace and nothing else**: no cluster-scope RBAC, no SCC grants, no
reads of cluster-scoped objects. The whole stack runs in that one namespace: supervisor, relay,
control plane, Redis, the container sandboxes, every Secret and the credential Role. Use it for
development and testing, not production.

### Before you start

- The namespace must already exist: creating one needs cluster scope.
- The cluster needs a default StorageClass, for the Redis PVC.
- A ResourceQuota of 8 CPU and 32 Gi covers the default stack several times over.
- `kubectl` is enough; `oc` is not needed.

### Bring it up

```bash
export LOG_DIR=/tmp/moca; mkdir -p "$LOG_DIR"
SH_GITHUB_CLIENT_ID=<client id> SH_SINGLE_NAMESPACE=<your-namespace> \
  deploy/k8s/setup.sh --target ocp-single >"$LOG_DIR/setup.log" 2>&1; echo "EXIT:$?"
tail -4 "$LOG_DIR/setup.log"
```

`SH_SINGLE_NAMESPACE` defaults to `moca-single`. It is **not** sticky: it is checked and applied
fresh on every run. Pointing it at a different namespace installs a second stack there; the first
stays until you remove it.

Without Routes, the run prints two `port-forward` commands and a `mocactl login` line, as on Kind
([Log in](kubernetes-kind.md#log-in)).

### How it stays within the namespace

| The `ocp` target                                                  | `ocp-single`                                                                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| creates the `moca`, `moca-sandbox`, `moca-credentials` namespaces | uses your existing namespace (checked, never created)                                                             |
| grants `nonroot-v2` to each ServiceAccount (`oc adm`)             | no SCC: every explicit UID and GID is removed, and restricted-v2 assigns them from the namespace's range          |
| Routes, a read of `ingresses.config/cluster`, TLS Secrets         | `port-forward` by default; Routes if you give a domain with `SH_ROUTE_DOMAIN` ([Routes](#routes-sh_route_domain)) |
| requires `oc`                                                     | `kubectl` only                                                                                                    |

The isolation the `ocp` target draws at namespace boundaries moves to NetworkPolicies on pod labels:
the default-deny, the sandbox's egress (the relay's attach port and the public internet only) and
the relay's exec port (supervisor only). The sandbox's own egress policy is the one that carries the
isolation, because other policies in your namespace can widen ingress (see the notes below). The
sandboxes mount no ServiceAccount token, so the kube API refuses them even where it is reachable.

Accept these costs, which come from sharing one namespace:

- The Secrets the `ocp` target keeps out of the sandbox namespace (the exec token, the Redis
  password, the control plane's keys) share the namespace with the sandbox pods. Anyone who can edit
  the namespace can read them.
- The control plane's Secret Role (`moca-control-plane-credentials`: get, create, update, patch,
  delete; no list) reaches **every** Secret in the namespace, not just user credentials. A
  compromised control plane can read and overwrite platform Secrets by name.
- The sandbox workspace and home are `emptyDir`s, so they are lost when a sandbox pod restarts.

### Notes for shared clusters

Shared clusters often carry policies and networks you cannot see with namespace rights. Check for
these:

- **The kube API's Service address may be reachable from a sandbox,** through a cluster-level
  allowance that namespace policies cannot override. The sandboxes mount no ServiceAccount token, so
  the API refuses them; treat it as a lost layer of defence, not an escape. The smoke reports this
  probe as a `note` on this target.
- **The node network may be publicly routable,** so the sandbox's internet rule admits it and a
  sandbox can reach its node's kubelet (10250) and SSH (22). Add those CIDRs to
  `SH_SANDBOX_EGRESS_EXCEPT` ([Isolation](kubernetes.md#isolation)).
- **A preinstalled `allow-same-namespace` policy** admits ingress from any pod in the namespace to
  every pod. Policies are additive, so the relay's exec port and Redis then accept any pod in the
  namespace. Sandboxes stay isolated, because their own egress policy blocks Redis and the exec port.
- **Image admission controllers** may need the images in an allowed registry. Pass them with
  `--image` and `--sandbox-image`.

### What does not work here

- **MicroVM hosts** cannot attach: their path is the relay's OpenShift Route, which this target does
  not render. This target has container sandboxes only and is never tiered.
- `SH_WORKLOAD_SANDBOXES=1` and `SH_RELAY_RELEASE_CONTROL=1` are refused.

### Verify ocp-single

```bash
K8S_LIVE_SMOKE=1 SMOKE_MODEL_URL=<endpoint> SMOKE_MODEL_TOKEN=<token> \
  deploy/k8s/smoke.sh --target ocp-single >"$LOG_DIR/smoke.log" 2>&1; echo "EXIT:$?"
```

This target has no in-pod mock model, so the smoke needs a real model credential. Export the same
`SH_SINGLE_NAMESPACE` you installed with; without it, the smoke looks in the kubeconfig's current
namespace. **Look for:** `EXIT:0` and `FAIL=0` at the end of the log.

### Routes (`SH_ROUTE_DOMAIN`)

`ocp-single` cannot learn a Route hostname by itself: reading the cluster's apps domain is a
cluster-scoped read. If your namespace has a custom domain (a wildcard DNS record and certificate
for `*.<domain>`, and an ingress controller that serves it), give the domain:

```bash
SH_GITHUB_CLIENT_ID=<client id> SH_SINGLE_NAMESPACE=<ns> SH_ROUTE_DOMAIN=<domain> \
  deploy/k8s/setup.sh --target ocp-single [--tls-secret NAME]
```

Two Routes are created in the namespace:

- `moca.<domain>`: the supervisor, TLS **passthrough** to a ghostunnel sidecar, as on the `ocp`
  target;
- `moca-control-plane.<domain>`: the control plane, edge TLS.

`SH_PUBLIC_HARNESS_URL` becomes the supervisor's Route, so `mocactl` needs no port-forward:

```bash
mocactl --control-plane-url https://moca-control-plane.<domain> login
```

The supervisor's certificate comes from the first of these that you give:

| Source                           | What setup.sh does                                                                     |
| -------------------------------- | -------------------------------------------------------------------------------------- |
| `--tls-secret NAME`              | references a preinstalled `kubernetes.io/tls` Secret by name; never copies it          |
| `--tls-cert FILE --tls-key FILE` | installs the pair as the `moca-supervisor-tls` Secret                                  |
| neither                          | generates a self-signed one, and says so (`NODE_EXTRA_CA_CERTS`, as on `--target ocp`) |

`--tls-secret` and `--tls-cert` together are refused. The edge Route embeds no certificate: the
ingress controller serves its own (on a custom domain, the wildcard).

`SH_ROUTE_DOMAIN` and `--tls-secret` are sticky. `SH_ROUTE_DOMAIN=` (set but empty) removes the
Routes and returns to port-forward access. Passing `--tls-cert` and `--tls-key` on a re-run replaces
a saved `--tls-secret`. The smoke still reaches the stack by port-forward.

## Tear it down

**Remove the smoke's leftovers, if you keep the stack.** The smoke stores a credential
`smoke-inference` and creates sessions under the subject `smoke:1`. Delete them through the control
plane, with a token minted the way the smoke mints it, inside the control-plane pod (on `ocp-single`,
use `-n <your namespace>`):

```bash
kubectl -n moca port-forward svc/moca-control-plane 18090:8080 >/dev/null 2>&1 &
PF=$!; sleep 3
HDR="$(mktemp)"
kubectl -n moca exec deploy/moca-control-plane -c control-plane -- \
  node --import tsx --input-type=module -e \
  "import { readFileSync } from 'node:fs'; import { makeSigner } from './src/token.ts';
   const s = makeSigner(readFileSync('/run/credentials/SH_SESSION_TOKEN_PRIVATE_KEY', 'utf8'));
   process.stdout.write(s.mint({ sub: 'smoke:1', tenant: 'smoke:1', roles: [], scope: ['api'], ttlSeconds: 900 }));" |
  sed 's/^/Authorization: Bearer /' >"$HDR"
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE -H @"$HDR" http://127.0.0.1:18090/v1/credentials/smoke-inference
for id in $(curl -s -H @"$HDR" http://127.0.0.1:18090/v1/sessions | jq -r '.sessions[].sessionId'); do
  curl -s -o /dev/null -w "$id %{http_code}\n" -X DELETE -H @"$HDR" "http://127.0.0.1:18090/v1/sessions/$id"
done
rm -f "$HDR"; kill "$PF"
```

Each delete answers 204.

**On each laptop,** delete your sessions (`mocactl sessions delete ID`) and credentials
(`mocactl credentials delete NAME`), then run `mocactl logout`. It revokes the login on the control
plane and deletes `auth.json`.

**On `--target ocp`,** delete the three namespaces, `moca`, `moca-sandbox` and `moca-credentials`.
Deleting `moca` deletes the Redis PVC, and with it every session and login. The `nonroot-v2` grants
are cluster objects; remove each one:

```bash
oc adm policy remove-scc-from-user nonroot-v2 -z <service account> -n <namespace>
```

**On `--target ocp-single`,** delete the namespace if it is yours to delete. Otherwise delete the
objects `setup.sh` created in it, including the PVC `data-redis-0`; list them with
`kubectl -n <ns> get deploy,statefulset,svc,configmap,secret,networkpolicy,role,rolebinding,serviceaccount,pvc,route`.
