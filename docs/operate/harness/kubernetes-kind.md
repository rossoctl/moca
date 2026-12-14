---
title: Try it on Kind
description: Bring up Moca Harness on a local Kind cluster with one command, log in with mocactl, check it, and remove it.
sidebar_position: 6
---

# Try it on Kind

> **Preview.** Moca Harness on Kubernetes is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](kubernetes.md#limits).

Use this page to run Moca Harness on a Kind cluster on your laptop. One command creates the cluster,
builds the images and installs the stack. What runs, and how it is isolated, is in
[Kubernetes and OpenShift](kubernetes.md).

## Before you start

You need:

- **kind 0.24.0 or newer.** It is the first release whose default CNI (kindnet) enforces
  NetworkPolicy, and this deployment's isolation _is_ NetworkPolicy. `setup.sh` refuses an older
  `kind` and says why.
- **Docker**, or podman's `docker` CLI.
- `kubectl`, `jq`, `openssl`, and `sha256sum` or `shasum`.
- A checkout of the Moca repository with its submodules
  (`git submodule update --init --recursive`), for `--build`.
- A GitHub OAuth app with **Enable Device Flow** ticked
  ([The GitHub OAuth app](single-vm.md#the-github-oauth-app)), or an [OIDC provider](../oidc-login.md).
- `mocactl` ([Set up mocactl](../../harness/how-to/set-up-mocactl.md)).

Most settings are environment variables with an `SH_` prefix. The prefix comes from Moca's former
name, serverless-harness; these are Moca's current settings.

## Bring it up

From the repository root:

```bash
SH_GITHUB_CLIENT_ID=<client id> deploy/k8s/setup.sh --target kind --build
```

`setup.sh` creates the kind cluster `moca` if it is missing (`KIND_CLUSTER` changes the name),
builds both images and loads them, creates the namespaces, generates the Secrets once, applies the
overlay, and waits until every workload is rolled out and every sandbox is attached to the relay.
Every kube call is pinned to the context `kind-moca`, never the shell's current one.

> **`kind create cluster` switches your current context.** When `setup.sh` creates the cluster,
> kind sets the current kube context to `kind-moca`. `setup.sh` itself never uses the current
> context, but your next bare `kubectl` talks to kind until you switch back
> (`kubectl config use-context <previous>`).

Choose the images:

- `--build` builds both images from this checkout. Use it the first time.
- With neither flag, `setup.sh` pulls `ghcr.io/rossoctl/moca:latest` and
  `ghcr.io/rossoctl/moca-remote-worker:latest` (or the refs you give with `--image` and
  `--sandbox-image`), and builds only if the pull fails.
- `--skip-build` assumes both images are already loaded, so a re-run takes seconds.

Each run stamps the loaded images' IDs on the pod templates (`moca.dev/image-id`). A rebuilt image
keeps its `:local` tag, so the stamp is what makes a new image restart the workloads that run it. An
unchanged image restarts nothing.

Other settings you may want on the first run: `SH_ADMIN_SUBJECTS`, `SH_ALLOW_OPERATOR_FALLBACK`
(default `false`), `SH_SANDBOX_COUNT` (default 2) and `SH_WAIT_SECONDS` (default 120, the wait for
sandboxes to attach). Every input is sticky; see [Re-running setup.sh](kubernetes.md#re-running-setupsh).

**Without `SH_GITHUB_CLIENT_ID`,** the control plane is installed with 0 replicas, because nobody
could log in, and `setup.sh` says so. Re-run with the client id set:

```bash
SH_GITHUB_CLIENT_ID=<client id> deploy/k8s/setup.sh --target kind --skip-build
```

## Log in

When it finishes, `setup.sh` prints how to reach the stack:

```
P6 is up on kind (context kind-moca). Reach it with two port-forwards:
  kubectl --context kind-moca -n moca port-forward svc/moca-supervisor 8080:8080
  kubectl --context kind-moca -n moca port-forward svc/moca-control-plane 8090:8080
then:  mocactl --control-plane-url http://127.0.0.1:8090 login
```

Run the two port-forwards in their own terminals. Then, in the terminal you run `mocactl` from,
export the control-plane URL, so every later command uses the same one (`mocactl` keys its cached
login on that URL):

```bash
export SH_CONTROL_PLANE_URL=http://127.0.0.1:8090
mocactl login
```

The control plane tells `mocactl` that the harness is at `http://127.0.0.1:8080`, so the
supervisor's port-forward must use local port 8080. If 8080 is taken, set `SH_PUBLIC_HARNESS_URL`
(for example `http://127.0.0.1:18080`) and re-run `setup.sh`; it then prints the matching
port-forward.

## Check it

```bash
mocactl doctor
mocactl credentials add anthropic --host api.anthropic.com --kind api-key \
  --endpoint https://api.anthropic.com </path/to/a/0600/file/holding/the/key
mocactl run "Run uname -a in your sandbox and reply with its output only."
```

Look for every `doctor` check green, and a reply holding a Linux `uname` line from the sandbox pod. A
gateway token is `--kind bearer` with its own host and endpoint. The secret is read from stdin, so it
never appears on a command line.

To check the stack without a model key, use the CI variant below.

## The CI variant (`kind-ci`)

`--target kind-ci` adds a scripted mock model to the supervisor pod and a placeholder client id, so
the live smoke can drive real turns with no model key and no login:

```bash
deploy/k8s/setup.sh --target kind-ci --build
K8S_LIVE_SMOKE=1 deploy/k8s/smoke.sh --target kind-ci
```

Look for `FAIL=0` on the last line. The smoke checks that every pod is up, every sandbox is
attached, authenticated turns run in a sandbox, the sandbox cannot reach Redis, the relay's exec
port or instance metadata, the supervisor drains, sessions survive a Redis restart, no container
restarted, and a session stays on its sandbox. With `SH_ASYNC_DRAIN=1` it also checks
[async fan-out](kubernetes-options.md#async-fan-out-sh_async_drain).

Both Kind targets share one cluster and so one `moca-settings`. The placeholder client id is the one
setting that is **not** sticky: a later `--target kind` run discards it and returns to 0
control-plane replicas, rather than coming up with an id nobody can log in with. Give that run a
real `SH_GITHUB_CLIENT_ID`.

## Remove it

```bash
kind delete cluster --name moca
```

This deletes every session, login and stored credential with the cluster. On the laptop, run
`mocactl logout` first if you want the login revoked as well as forgotten.
