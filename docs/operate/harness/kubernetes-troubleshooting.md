---
title: Troubleshooting on Kubernetes
description: Symptoms and fixes for Moca Harness on Kind and OpenShift, from setup.sh refusals to probes, sandboxes that do not attach, and the live smoke.
sidebar_position: 10
---

# Troubleshooting on Kubernetes

Use this page when `setup.sh`, the live smoke or a running Moca Harness stack on Kubernetes misbehaves.
For microVM hosts, see [Add microVM hosts](kubernetes-microvm-hosts.md#troubleshooting). For problems
common to every deployment, see [Troubleshooting](../day-2/troubleshooting.md).

The commands are written for Kind (`--context kind-moca`, as `setup.sh` and `smoke.sh` always pin
it). On OpenShift, drop `--context kind-moca`; on `ocp-single`, use your namespace for every
namespace.

## setup.sh refuses to run

**`StatefulSet redis ... runs ..., not Valkey`.** The stack runs Valkey 9, which cannot read the RDB
format 12 that Redis 7.4 writes. A namespace installed with Redis would crash-loop `redis-0`, so
`setup.sh` refuses before applying anything. Either keep Redis, by setting `SH_REDIS_IMAGE` to the
running image pinned by digest on every run, or start Redis empty on Valkey. **Starting empty loses
every session and login.**

```bash
# To keep it: the repository from the StatefulSet, the digest from the pod (imageID is a bare
# sha256:... on some runtimes), joined as SH_REDIS_IMAGE=<repository>@sha256:<digest>.
kubectl -n <ns> get statefulset redis -o jsonpath='{.spec.template.spec.containers[0].image}'
kubectl -n <ns> get pod redis-0 -o jsonpath='{.status.containerStatuses[0].imageID}'
# Or start empty:
kubectl -n <ns> delete statefulset redis && kubectl -n <ns> delete pvc data-redis-0
```

The refusal prints the value to set. When the StatefulSet's image is already pinned by digest, it is
that image. A relay that is running while Redis comes back empty writes its sandboxes' records again
within 30 seconds. If they do not come back, restart the relay
(`kubectl -n <ns> rollout restart deploy/sandbox-relay`).

**`PVC data-redis-0 ... has no StatefulSet redis`.** The StatefulSet was deleted without its claim.
The new pod would adopt the claim, and nothing records which image wrote it. Set `SH_REDIS_IMAGE` to
that image (the refusal names Valkey for a claim Valkey wrote), or delete the claim to start empty.

## Kind on macOS with Podman

Two workarounds may be needed with Podman behind the `docker` CLI on macOS. Neither is expected on
Linux with Docker.

- **A proxy in your shell.** `kind create` copies `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` into the
  node's containerd. A proxy on `127.0.0.1` then points at the node itself, and in-cluster pulls fail
  with `proxyconnect tcp: dial tcp 127.0.0.1:...`. Create the cluster without them, then run
  `setup.sh` as usual (it reuses an existing `moca` cluster):

  ```bash
  env -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy -u NO_PROXY -u no_proxy \
    kind create cluster --name moca
  ```

  A cluster already created with the proxy must be deleted and created again.

- **Flaky DNS from pods.** The node's `/etc/resolv.conf` from the Podman network can list an
  unreachable IPv6 nameserver first. Agent commands then fail with `Could not resolve host`. First
  look for upstream errors in `kubectl --context kind-moca -n kube-system logs -l k8s-app=kube-dns`,
  then point CoreDNS at public resolvers:

  ```bash
  kubectl --context kind-moca -n kube-system get configmap coredns -o yaml |
    sed 's#forward . /etc/resolv.conf#forward . 1.1.1.1 8.8.8.8#' |
    kubectl --context kind-moca apply -f -
  kubectl --context kind-moca -n kube-system rollout restart deployment/coredns
  ```

## Pods do not become Ready

**`redis-0` stays Pending.** Its PVC binds only through a default StorageClass. `setup.sh` warns when
the cluster has none. Mark one as default (`storageclass.kubernetes.io/is-default-class=true`).

**`redis-0` is never created on OpenShift.** See the SCC patch in
[Install on OpenShift](kubernetes-openshift.md#bring-it-up).

**The control plane stays 0/1.** If you gave no `SH_GITHUB_CLIENT_ID` (or OIDC issuer), it is
installed at 0 replicas on purpose. Otherwise it reconnects to Redis with a bounded backoff, and its
`/readyz` fails while Redis is down, so it recovers by itself once Redis is up. If it stays unready,
its log shows `[control-plane] redis client error: ...`; check `redis-0`.

**The supervisor never becomes Ready on a pulled image.** A pulled image older than your checkout
may not match the manifests, and the startup probe fails. Use `--build` on Kind, or an image built
from your checkout with `--image` on OpenShift.

### Kubelet probes and the node-CIDR fallback

If NetworkPolicy filtered the kubelet's probes, the supervisor (8081) and control plane (8080) would
never become Ready, with probe timeouts in `kubectl describe pod`. kindnet admits traffic from the
node before any policy, so Kind does not need this. On another CNI, add a policy allowing ingress
from the node CIDR to those two ports:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: probes-from-nodes, namespace: moca }
spec:
  podSelector:
    {
      matchExpressions: [{ key: app, operator: In, values: [moca-supervisor, moca-control-plane] }],
    }
  policyTypes: [Ingress]
  ingress:
    - from: [{ ipBlock: { cidr: <node CIDR> } }]
      ports: [{ protocol: TCP, port: 8081 }, { protocol: TCP, port: 8080 }]
```

On OpenShift the ghostunnel sidecars are probed too, on their status ports: 8453 on the supervisor
pods, 8454 and 8455 on the relay pods. If you need this fallback there, add `sandbox-relay` to the
selector's values, and `{ protocol: TCP, port: 8453 }`, `{ protocol: TCP, port: 8454 }` and
`{ protocol: TCP, port: 8455 }` to its ports, or the sidecars stay NotReady.

**`port-forward` is filtered.** If your CNI filters it, the smoke's turn and login checks fail. The
fix is the same: allow the node CIDR on that port.

## Sandboxes do not attach

**`only 0 of N sandboxes attached to the relay`.** The relay retries each sandbox's presence write
until it lands or the sandbox detaches, so a late Redis only delays the records. If the count stays
short, read the two logs the message names:
`kubectl --context kind-moca -n moca logs deployment/sandbox-relay` (look for `presence put failed ...`)
and `kubectl --context kind-moca -n moca-sandbox logs statefulset/moca-sandbox`.

## A container restarted

The likeliest cause is the supervisor OOM-killed at its 1Gi limit
(`kubectl --context kind-moca -n moca describe pod` shows `OOMKilled`). Raise the memory request and
limit together ([Scaling](kubernetes.md#scaling)). A worker that dies inside the pod is not a
container restart: look for `worker_exit` in the supervisor's log.

## The live smoke

**Where the smoke keeps its logs.** On any failed check, `smoke.sh` keeps its working directory and
prints `logs kept in <dir>` (mode 0700). It holds the port-forward logs and each turn's event stream;
files holding tokens are deleted first. A run that passes removes it. A smoke that stops before the
checks (`port-forward to the supervisor never came up`) prints the port-forward log itself.

**Two smokes back to back fail at the control plane.** The previous run restarted Redis, and the
control plane takes 5–10 seconds to reconnect. Wait for `/readyz`, or re-run `setup.sh`, in between.

**`could not tell affinity from luck`.** All four first turns landed on one sandbox, so the
session-affinity check could not prove anything. It still passes; re-run the smoke for a run that
proves affinity. A failure names the session that moved and both pod names.

**Every `/turn` answers 404.** A leftover `port-forward` on the harness port or on `18090` is in the
way. Stop it and re-run.

## A sandbox can reach the kube API on Kind

On single-node Kind, `kubernetes.default.svc:443` and the node's port 10250 are open from a sandbox,
although the egress rule excepts `10.0.0.0/8`. kindnet enforces NetworkPolicy only in the forwarding
path, and traffic from a pod to its own node never passes it. Sandboxes mount no ServiceAccount
token, so the API answers `/version` and refuses `secrets`. No manifest change can fix this on
kindnet, so the smoke reports it as a note on Kind and requires it to be blocked on `--target ocp`.
kindnet also accepts all UDP port 53, so the DNS policies are not exercised on Kind either. Check
isolation on your real cluster ([Verify](kubernetes-openshift.md#verify)).

## The control plane's keys in the generator pod's log

`setup.sh` runs a short-lived pod, `moca-genkeys`, to generate the control plane's keys. For the
pod's few seconds of life, the keys are also in its container log on the node, readable by anyone
with `pods/log` in `moca`. `--rm` deletes the pod and its log when the run completes. If `setup.sh` is
killed in that window, delete it yourself:
`kubectl --context kind-moca -n moca delete pod moca-genkeys --ignore-not-found`. `setup.sh` also
deletes a leftover one before it starts.
