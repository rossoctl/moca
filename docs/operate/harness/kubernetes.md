---
title: Kubernetes and OpenShift
description: Run Moca Harness as ordinary Kubernetes workloads on Kind or OpenShift, and how its front door, scaling, Secrets and isolation work.
sidebar_position: 5
---

# Kubernetes and OpenShift

> **Preview.** Moca Harness on Kubernetes is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](#limits).

Use these pages to run Moca Harness on a Kubernetes cluster: Kind on your laptop, or OpenShift. This
page explains what runs and how it is kept apart; the pages listed below install it. Kubernetes is
the first path planned for Stable. What Stable requires is in
[Maturity and lifecycle](../../reference/maturity-and-lifecycle.md).

Kubernetes runs the same processes, with the same settings, as [Single VM](single-vm.md) and
[Docker Compose](compose.md). Only the process manager, the addressing and the way isolation is
enforced differ. Here, isolation comes from namespaces, NetworkPolicy, Secrets and pod lifecycle.

## Choose a target

One script, `deploy/k8s/setup.sh`, installs every target. Pick one with `--target`:

| Target       | For                                                            | Page                                                                                |
| ------------ | -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `kind`       | Trying Moca Harness on your laptop                             | [Try it on Kind](kubernetes-kind.md)                                                |
| `kind-ci`    | Kind plus a mock model, so a smoke test runs with no model key | [Try it on Kind](kubernetes-kind.md#the-ci-variant-kind-ci)                         |
| `ocp`        | OpenShift, where you can create namespaces and grant SCCs      | [Install on OpenShift](kubernetes-openshift.md)                                     |
| `ocp-single` | OpenShift, where you can edit one namespace and nothing else   | [Install on OpenShift](kubernetes-openshift.md#install-in-one-namespace-ocp-single) |

Then, as you need them:

- [Add microVM hosts](kubernetes-microvm-hosts.md): run each command in a Firecracker microVM on KVM
  hosts outside the cluster (OpenShift only).
- [Opt-in features](kubernetes-options.md): async fan-out, early workspace release, test users, the
  file credential store, and Moca Sandbox in the same namespace.
- [Troubleshooting on Kubernetes](kubernetes-troubleshooting.md).

## What runs

| Workload                        | Namespace          | Ports                                                            | Reached by                                                                                     |
| ------------------------------- | ------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Deployment `moca-supervisor`    | `moca`             | 8080 data; 8081 admin; 8443 ghostunnel and 8453 its status (OCP) | users: `port-forward` on Kind, the passthrough Route on OCP; kubelet on 8081 (and 8453 on OCP) |
| Deployment `sandbox-relay`      | `moca`             | 9443 Attach; 9444 SandboxExec                                    | sandboxes on 9443 only; supervisor pods on 9444 only                                           |
| StatefulSet `redis`             | `moca`             | 6379                                                             | supervisor, relay, control plane                                                               |
| Deployment `moca-control-plane` | `moca`             | 8080                                                             | users (`port-forward` on Kind, an edge Route on OCP); the supervisor's workers                 |
| StatefulSet `moca-sandbox`      | `moca-sandbox`     | none                                                             | nothing: each sandbox dials out to the relay                                                   |
| per-user credentials (Secrets)  | `moca-credentials` | none                                                             | the control plane, through the kube API                                                        |

The supervisor runs a pool of forked workers that run the agent sessions. The relay connects those
workers to the container sandboxes (`remote-worker`), where the agent's commands run. Redis holds
sessions and logins. The control plane handles login and stores each user's inference credential.

The relay has two Services, `sandbox-relay-attach` (9443) and `sandbox-relay-exec` (9444), so the
address a sandbox is given has no route to the exec port. The supervisor's Service is
`moca-supervisor` (8080, 8081), and on OpenShift also `moca-supervisor-tls` (8443).

Redis runs Valkey 9 (`valkey/valkey:9-alpine`) on a PVC, `data-redis-0`, so it needs a default
StorageClass.

```
deploy/k8s/
├── base/                 namespaces, workloads, Services, NetworkPolicy, RBAC
├── overlays/kind/        local images (dev.local/...:local), port-forward access
├── overlays/kind-ci/     kind + a loopback mock model in the supervisor pod
├── overlays/ocp/         ghostunnel sidecar, Routes, router and openshift-dns rules
├── overlays/ocp-single/  everything in one namespace, no SCC grants
├── setup.sh              bring it up; idempotent
├── smoke.sh              the live smoke (K8S_LIVE_SMOKE=1)
└── tests/setup.test.sh   setup.sh with every external command mocked
```

## Re-running setup.sh

`setup.sh` is idempotent. A re-run with nothing changed converges without restarting any pod or
touching any Secret. `--help` prints the full synopsis.

**Inputs are sticky.** A re-run keeps every input you do not give it. To change one input, re-run
with just that one. A variable that is **unset** keeps the stored value. A variable set to **empty**
clears it: `SH_ADMIN_SUBJECTS= deploy/k8s/setup.sh ...` removes every admin.

Settings live in two ConfigMaps in the `moca` namespace (neither holds a secret):

| ConfigMap       | Holds                                                                                                                                                                                                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `moca-settings` | `SH_GITHUB_CLIENT_ID`, `SH_ADMIN_SUBJECTS`, `SH_ALLOW_OPERATOR_FALLBACK`, `SH_API_TOKEN_TTL_SECONDS`, `SH_SESSION_TOKEN_TTL_SECONDS`, `SH_MODEL_CATALOG_HOSTS`, `SH_WORKSPACE_IDLE`, `SH_PUBLIC_HARNESS_URL`, `SH_ASYNC_DRAIN`, `LEAF_RESULT_TTL_SECONDS`, `SH_TRUSTED_PROXY_HOPS`, the OIDC settings, and the sandbox tiers |
| `moca-setup`    | `SH_SANDBOX_COUNT`, `SH_SANDBOX_EGRESS_EXCEPT`, `SH_WORKLOAD_SANDBOXES`, `SH_RELAY_RELEASE_CONTROL`; on OpenShift `--image`, `--sandbox-image`, `SH_P4_SANDBOX_IDS` and `SH_SANDBOX_DEFAULT_TIER`; on `ocp-single` `SH_ROUTE_DOMAIN`, `--tls-secret`, `SH_CREDENTIAL_STORE` and `--profile`                                  |

See what the next run will reuse with
`kubectl -n moca get configmap moca-settings moca-setup -o yaml`. A failed read of either ConfigMap
aborts the run rather than resetting the inputs.

`setup.sh` stamps a hash of the settings on the control plane's and the supervisor's pod templates
(`moca.dev/settings-hash`). The apply therefore restarts both exactly when a setting changes. The
supervisor drains on the roll, with a 120-second grace. A key you add to `moca-settings` by hand is
not in the hash: roll the pods yourself
(`kubectl -n moca rollout restart deployment/moca-supervisor deployment/moca-control-plane`).

The settings you are most likely to change:

- **`SH_GITHUB_CLIENT_ID`**: the GitHub OAuth app users log in with. It needs **Enable Device Flow**
  ticked ([The GitHub OAuth app](single-vm.md#the-github-oauth-app)). Without it, the control plane
  is installed with 0 replicas, because nobody could log in. To use an OIDC provider instead, see
  [OIDC login](../oidc-login.md).
- **`SH_ADMIN_SUBJECTS`**: the subjects with the admin role, for example `github:12345`.
- **`SH_API_TOKEN_TTL_SECONDS`, `SH_SESSION_TOKEN_TTL_SECONDS`**: token lifetimes in whole seconds.
  Empty means the control plane's defaults: 900 for the API token a login gets, 300 for a session
  token. `mocactl` renews its API token by itself, so a longer value buys little and delays
  revocation: `mocactl logout` stops new tokens at once, but a token already minted stays valid for
  its whole lifetime.
- **`SH_MODEL_CATALOG_HOSTS`**: comma-separated **bare hostnames** the control plane's model catalog
  may contact besides `api.anthropic.com` and the default inference endpoint. Add each gateway your
  users' credentials name; without it, listing and choosing models fails with
  `model_catalog_unavailable`. A scheme, port or path is refused.
- **`SH_WORKSPACE_IDLE`**: how long a container sandbox keeps a session's workspace after its last
  command, as hours, minutes and seconds in that order (`8h`, `90m`, `1h30m`). Empty means `8h`. A
  value without a unit, a sign, a fraction or zero is refused. **A change restarts every
  `moca-sandbox` pod, which resets every container session's workspace**, so change it at a quiet
  time.
- **`SH_PUBLIC_HARNESS_URL`** (Kind, and `ocp-single` without Routes): the harness URL the control
  plane advertises, by default `http://127.0.0.1:8080`. Set it when local port 8080 is taken; its
  port also becomes the printed `port-forward` port. It must be `http://HOST:PORT`.
- **`SH_SANDBOX_COUNT`**: the number of container sandboxes (default 2, at most 4 digits; 0 runs
  none). To return to a default, pass it explicitly (`SH_SANDBOX_COUNT=2`).
- **`SH_TRUSTED_PROXY_HOPS`**: how many proxies in front of the control plane append to
  `X-Forwarded-For`. Empty means 1, the OpenShift router.
- **`SH_REDIS_IMAGE`** (not sticky): run another Redis image instead of Valkey 9. See
  [Troubleshooting](kubernetes-troubleshooting.md).

Every variable is listed in [Configuration](../../reference/configuration.md).

## The front door is L4

**Nothing that speaks HTTP may sit in front of the supervisor's port 8080.** That rules out an
Ingress, an OpenShift edge or re-encrypt Route, and a service-mesh sidecar.

The supervisor works per connection. It accepts a TCP connection, reads the request head, picks a
worker (`leastInFlight` or `stickyBySession`), admits or refuses the connection against that
worker's capacity, and hands the socket itself to the worker. An HTTP proxy terminates the client's
connection and pools its own upstream connections, so many users' turns would arrive over a few
long-lived connections. Routing, admission and stickiness would then apply to the proxy's
connections, not the users'. Nothing would fail visibly; they would just stop meaning anything.

- **On Kind,** users reach 8080 by `kubectl port-forward`, which is a byte stream to the pod.
- **On OpenShift,** a **ghostunnel sidecar** in the supervisor pod terminates TLS. It is a
  byte-for-byte TCP proxy on 8443 that forwards to `127.0.0.1:8080`. The Route `moca` is
  **passthrough**, so the router routes on SNI and never decrypts. Each client connection becomes
  exactly one supervisor connection. The control plane is ordinary HTTP, so it gets an edge Route.

The ghostunnel image is `docker.io/ghostunnel/ghostunnel:v1.11.3`, pinned by digest in
`overlays/ocp/kustomization.yaml`. Docker Hub is the project's only official channel.

Each ghostunnel sidecar's readiness probe is `GET /_metrics` on its own status port: 8453 beside the
supervisor, 8454 and 8455 beside the relay's attach and exec sidecars. No NetworkPolicy admits the
status ports, so only the kubelet's probes reach them.

The manifest tests fail on any `Ingress` object, and on an OpenShift supervisor Route that is not
passthrough to the sidecar's port.

## Scaling

**The worker count is pinned, not inferred.** `base/supervisor.yaml` sets these together:

| Setting                       | Value                 | Why                                                                 |
| ----------------------------- | --------------------- | ------------------------------------------------------------------- |
| `SH_WORKERS`                  | `2`                   | the worker count, W                                                 |
| `resources.limits.cpu`        | `"2"`                 | one CPU per worker                                                  |
| `resources.requests.memory`   | `768Mi` (limit `1Gi`) | at least W × 256Mi (the per-process footprint), plus 256Mi headroom |
| `SH_TURNS_PER_WORKER` (trial) | `4`, as in Compose    | a trial value, not yet measured for production                      |

Change them together. The manifest tests fail when the memory request is below W × 256Mi. If you
left `SH_WORKERS` unset, it would follow the CPU limit, and a CPU change would then silently change
the memory needed.

**The supervisor and its whole pool are one container.** The workers are forked and receive sockets
over IPC, which cannot cross containers. Never split the workers into their own containers or
Deployments.

**You may run more supervisor pods.** Set `replicas` in an overlay. With `leastInFlight` (the
default `SH_ROUTING_POLICY`), the workers share nothing but Redis, so more pods simply add capacity.
With `stickyBySession`, affinity holds only within one pod: the Service spreads connections across
pods without looking at the session.

**No autoscaler ships.** Queue depth is the wrong signal to size the front door by, because async
turns share one admission budget with interactive turns. Watch `async_queue_depth` and
`async_oldest_age_ms` on the admin port ([Async fan-out](kubernetes-options.md#async-fan-out-sh_async_drain)),
alert on them, and set `replicas` yourself. Async fan-out is `replicas` × `SH_WORKERS` wide: each
worker runs one queued turn at a time.

**The relay stays at one replica** (`strategy: Recreate`). Each sandbox's Attach stream is held by
one relay process, so two replicas would split the sandboxes between them and an exec could reach
the wrong one.

**Sandboxes:** `SH_SANDBOX_COUNT` sets the StatefulSet's replicas. Each pod's `SANDBOX_ID` is its
name (`moca-sandbox-0`, `-1`, ...), so sandbox IDs never collide.

For sizing guidance, see [Sizing and scaling](../day-2/sizing-and-scaling.md).

## Secrets

`setup.sh` generates every Secret on its first run and **never rotates one**. A re-run keeps every
existing value and fills in only a missing key. "Absent" is the only state that counts as missing:
any other API error (a timeout, an RBAC denial, an expired login) aborts the run. No value is ever
put on a command line; values travel through pipes and are applied on stdin.

| Secret                   | Namespace      | Keys                                                                                                     | Consumed by                                                                                                                    |
| ------------------------ | -------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `moca-relay`             | `moca`         | `SH_RELAY_TOKEN`, `MOCA_RELAY_EXEC_TOKEN`                                                                | relay (both, env); supervisor (`MOCA_RELAY_EXEC_TOKEN` only, env)                                                              |
| `moca-redis`             | `moca`         | `REDIS_PASSWORD`, `REDIS_URL`, `redis.conf`                                                              | Redis (`redis.conf` as a file; `REDIS_PASSWORD` as `REDISCLI_AUTH` for probes); supervisor, relay, control plane (`REDIS_URL`) |
| `moca-redis-provisioner` | `moca`         | `REDIS_PASSWORD`, `REDIS_URL` (only with `SH_WORKLOAD_SANDBOXES=1`; kept when off)                       | provisioner (its own Redis user, `GET` on `sh:wl:*` only)                                                                      |
| `moca-mu1`               | `moca`         | `SH_SESSION_TOKEN_PRIVATE_KEY`, `SH_SESSION_TOKEN_PUBLIC_KEYS`, `SH_CREDENTIAL_KEK`, `SH_EXCHANGE_TOKEN` | control plane (private key, KEK, exchange token as files); supervisor (exchange token as a file, public keyset as env)         |
| `moca-test-users`        | `moca`         | `SH_TEST_USER_SECRET` (only while `SH_TEST_USERS` > 0; deleted when off)                                 | control plane (as a file)                                                                                                      |
| `moca-relay-release`     | `moca`         | `MOCA_RELAY_RELEASE_TOKEN` (only with `SH_RELAY_RELEASE_CONTROL=1`; kept when off)                       | relay and control plane (as a file each)                                                                                       |
| `moca-relay-attach`      | `moca-sandbox` | `SH_RELAY_TOKEN` (copied from `moca-relay`)                                                              | sandboxes                                                                                                                      |
| `moca-supervisor-tls`    | `moca` (OCP)   | `tls.crt`, `tls.key`                                                                                     | ghostunnel sidecar                                                                                                             |

`moca-mu1` holds the control plane's keys. The name is historical.

- The tokens and the Redis passwords are `openssl rand -hex 32`.
- `REDIS_URL` and `redis.conf` are derived again from the Redis passwords on every run, so they never
  disagree.
- With workload sandboxes on (`SH_WORKLOAD_SANDBOXES=1`), `moca-provisioner` reads Redis as a user of
  its own that may only `GET` keys under `sh:wl:*`. `redis.conf` holds the SHA-256 of that user's
  password, not the password. Adding the user, changing its password or turning the feature off
  restarts `redis-0`.
- The control plane's keys come from its own generator, run once in the harness image as the pod
  `moca-genkeys`, and are validated before anything is written.
- `moca-supervisor-tls` is replaced only when you pass `--tls-cert`.

**To rotate a Secret on purpose,** delete it, re-run `setup.sh`, then restart what consumes it. The
re-run needs no other input, because inputs are sticky. For example, the relay tokens on Kind:

```bash
kubectl --context kind-moca -n moca delete secret moca-relay
deploy/k8s/setup.sh --target kind --skip-build
kubectl --context kind-moca -n moca rollout restart deployment/sandbox-relay deployment/moca-supervisor
kubectl --context kind-moca -n moca-sandbox rollout restart statefulset/moca-sandbox
```

For `moca-redis`, restart `redis` as well. For `moca-redis-provisioner`, the re-run restarts `redis`
itself; restart `deployment/moca-provisioner`. For `moca-mu1`, the re-run restarts the control plane;
restart the supervisor too.

> **Rotating `moca-mu1` logs everyone out**: a new signing key invalidates every API and session
> token. If the KEK changes, **every stored credential becomes unreadable**: the per-user
> credentials in `moca-credentials` are sealed under `SH_CREDENTIAL_KEK`, and there is no way back
> without the old KEK. A half keypair (a private key without its public keyset, or the reverse) is
> refused: delete both keys to generate a new pair.

## Isolation

Each namespace has a default-deny NetworkPolicy in both directions. Each workload's own policy then
allows exactly its edges.

| Pod           | Ingress allowed                                                                                                                                                                       | Egress allowed                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| supervisor    | 8080: nothing from the pod network (`port-forward` and the OCP sidecar's loopback are not filtered). 8443 (OCP): the router namespace. 8081: pods in `moca`; kubelet probes (the CNI) | DNS; `redis` 6379; `sandbox-relay` 9444; `moca-control-plane` 8080; `0.0.0.0/0` TCP 443 (model API)                                              |
| relay         | 9443 from pods in `moca-sandbox`; 9444 from `moca-supervisor` pods only                                                                                                               | DNS; `redis` 6379                                                                                                                                |
| Redis         | 6379 from supervisor, relay, control plane                                                                                                                                            | none                                                                                                                                             |
| control plane | 8080 from `moca-supervisor` pods; the router namespace (OCP edge Route)                                                                                                               | DNS; `redis` 6379; `0.0.0.0/0` TCP 443 and 6443 (kube API, GitHub)                                                                               |
| sandbox       | none                                                                                                                                                                                  | DNS; `sandbox-relay` 9443; `0.0.0.0/0` **except** `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16` (all ports) |

DNS is `kube-system` port 53; the OpenShift overlay adds `openshift-dns` port 5353.

The sandbox rule lets agent commands reach the internet while blocking every cluster-internal
address: Pod and Service CIDRs sit inside the private ranges on Kind and OpenShift. It also blocks
cloud instance metadata (`169.254.169.254`).

**A publicly routable node network is not covered.** The rule assumes that everything that is not
the internet uses one of those ranges. Some clusters put their nodes on a publicly routable range.
There, a sandbox can reach its node's kubelet (10250) and SSH (22), and other hosts on that network.
Add those ranges with `SH_SANDBOX_EGRESS_EXCEPT`, a comma-separated list of IPv4 CIDRs appended to
the `except` list:

```bash
SH_SANDBOX_EGRESS_EXCEPT=203.0.113.0/24,198.51.100.0/24 deploy/k8s/setup.sh --target ocp ...
```

It is empty by default. Each entry must be a canonical CIDR (the network address, prefix 1-32) not
already in the built-in list; `setup.sh` refuses anything else before it touches the cluster. It is
sticky; `SH_SANDBOX_EGRESS_EXCEPT=` clears it. Find the node network in the `INTERNAL-IP` column of
`kubectl get nodes -o wide`, or ask the cluster administrator if you cannot read nodes.

The only Secret any Moca object references in the sandbox namespace is the attach token (OpenShift
adds its own pull Secrets there). The exec token, the Redis password and the control plane's keys
never exist there, and sandboxes mount no ServiceAccount token.

**A CNI that enforces NetworkPolicy is a hard requirement.** On a CNI that ignores NetworkPolicy,
every row above is open, and nothing else stands in. kind 0.24.0 and newer (kindnet) and OpenShift's
OVN-Kubernetes enforce it.

## Limits

These are the container tier's limits, the same as on the single VM.

- **No sandbox isolation between users.** Every user's turns lease the same sandbox pods. Each
  session gets its own directory under `/workspace`, but that is not a security boundary: sessions
  share the pod, the Unix user and the process list. For a sandbox per command, use
  [microVM hosts](kubernetes-microvm-hosts.md).
- **The harness worker holds the user's inference credential during a turn.** With the default
  tenancy, a user's inference secret reaches the shared harness worker for the length of a turn, in
  the model request's headers. The sandbox never receives it: an Exec carries only the command,
  stdin, timeout and workspace key. So the agent's commands cannot read a user's key, but one harness
  process holds every user's key during their turns.
- **Open egress from sandboxes** to the whole internet, on any port. Instance metadata and the
  cluster ranges are blocked ([Isolation](#isolation)); nothing else is.
- **Workspaces are on node disk with no quota.** `/workspace` is the pod's writable layer (an
  `emptyDir` with no `sizeLimit` on `ocp-single`). What bounds it is the idle sweep
  (`SH_WORKSPACE_IDLE`): a longer value holds more idle sessions' files at once. Under node disk
  pressure the kubelet evicts a sandbox pod, which loses all its workspaces.
- **A sandbox pod restart resets its workspaces.** The next turn of each affected session reports a
  `workspace_reset`.
