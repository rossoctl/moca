---
sidebar_position: 1
---

# Docker Compose (trial)

> **Preview.** The Docker Compose trial is implemented but not yet declared Stable; interfaces
> and limits may change. Known limits: [What the trial does not claim](#what-the-trial-does-not-claim).
> It is a trial by design and will not be promoted to Stable. Labels are explained in
> [Maturity and lifecycle](../../reference/maturity-and-lifecycle.md).

Use this page to try Moca Harness on a dev machine in about five minutes, with no root. It runs
the supervisor and its worker pool, the sandbox relay, Redis and one container sandbox under
Docker Compose. You can add the control plane that [`mocactl`](../../../packages/mocactl) logs in
through (see [Using mocactl](#using-mocactl-the-control-plane)).

**This is a trial, not a deployment for a team.** For that, use [Single VM](single-vm.md) or
[Kubernetes and OpenShift](kubernetes.md). Kubernetes is the first path planned for Stable. The
single VM carries the systemd hardening and reboot handling that this trial leaves out. All three
run the same processes with the same environment. Only the process manager and the addressing
differ.

## Try it

You need Docker (or podman's `docker` CLI) with Compose (`docker compose` or `docker-compose`),
and `curl`. A turn needs a model, so pass a credential through:

```bash
curl -fsSL https://raw.githubusercontent.com/rossoctl/moca/main/deploy/compose/install.sh \
  | ANTHROPIC_API_KEY=sk-ant-... sh
```

`install.sh` does four things:

1. It fetches `docker-compose.yml` into `~/.serverless-harness`. `SH_COMPOSE_DIR` changes the
   location. (Moca was first called serverless-harness. That name survives in this directory and
   in the `SH_` prefix of its environment variables.)
2. It writes `~/.serverless-harness/.env` (mode 0600) **once**. A re-run never overwrites it, but
   adds any credential that is missing. The file holds:
   - `SH_RELAY_TOKEN`: yours if you set it, otherwise 32 random bytes. It reaches the relay and
     the sandbox through `.env` only, never a command line. The script does not prompt for it,
     because under `curl | sh` the script _is_ stdin.
   - `MOCA_RELAY_EXEC_TOKEN`: 32 random bytes, the supervisor's credential for the relay's
     `SandboxExec`. It reaches the relay and the supervisor, never the sandbox.
   - `SH_TURNS_PER_WORKER=4`: a trial value, not a measured one.
   - The model variables set in your shell (`ANTHROPIC_*`, `OPENAI_*`, `SH_MODEL*`).
   - With `SH_GITHUB_CLIENT_ID` (see [Using mocactl](#using-mocactl-the-control-plane)): that
     client ID, `COMPOSE_PROFILES=control-plane`, and the control plane's four secrets
     (`SH_SESSION_TOKEN_PRIVATE_KEY`, `SH_SESSION_TOKEN_PUBLIC_KEYS`, `SH_CREDENTIAL_KEK`,
     `SH_EXCHANGE_TOKEN`). The harness image's own key generator makes them, so the host needs
     the `docker` CLI but not `openssl`. They reach `.env` through stdout, never a command line.
3. It pulls the images (`docker compose pull`). `up -d` alone pulls only when no local image
   matches, so an old `:latest` would keep running. The pull is fail-closed: if the registry is
   unreachable, nothing starts. `SH_SKIP_PULL=1` runs the local images instead, for an offline
   host or an `SH_HARNESS_IMAGE` you built yourself.
4. It runs `docker compose up -d` in that directory.

Then check that a turn runs:

```bash
curl -s -H 'Content-Type: application/json' -d '{"prompt":"Run uname -a and tell me the kernel."}' \
  http://127.0.0.1:8080/turn
cd ~/.serverless-harness && docker compose logs -f     # watch it
```

## What runs, and the one constraint on its shape

| Service         | What it is                                                                     | Network                       | Reachable from the host |
| --------------- | ------------------------------------------------------------------------------ | ----------------------------- | ----------------------- |
| `supervisor`    | `packages/supervisor` and its `SH_WORKERS` forked turn workers                 | `moca-brain`                  | `127.0.0.1:8080` only   |
| `sandbox-relay` | `packages/sandbox-relay`: sandboxes attach here and it mirrors them into Redis | `moca-brain` + `moca-sandbox` | no                      |
| `sandbox`       | one `remote-worker` (`SANDBOX_ID=sh-sandbox-0`) dialing the relay              | `moca-sandbox`                | no                      |
| `redis`         | `docker.io/valkey/valkey:9-alpine`, the image `setup-vm.sh` pins               | `moca-brain`                  | no                      |
| `control-plane` | `packages/control-plane`, only under the `control-plane` profile               | `moca-brain`                  | `127.0.0.1:8090` only   |

**The supervisor and its whole worker pool are one container.** The supervisor starts its
workers with `child_process.fork()` and hands each accepted socket to a worker over IPC. `fork()`
cannot create a process in another container. So scale the worker count with `SH_WORKERS` inside
the `supervisor` service. Do not add replicas or per-worker services. For more capacity than one
container's CPUs give you, run another copy of the whole stack (its own `SH_COMPOSE_DIR`,
`SH_PORT` and project name) behind whatever fronts them.

**Redis is not published.** It holds `sh:sandbox:records`, so anyone who can write to it chooses
the executor for every turn. The supervisor's unauthenticated admin listener (`8081`, `/metrics`)
is not published either. Reach it from inside the container:

```bash
docker compose exec supervisor wget -qO- http://127.0.0.1:8081/metrics
```

**Two networks keep the sandbox away from Redis and the supervisor.** `redis` and `supervisor`
join `moca-brain` only. `sandbox` joins `moca-sandbox` only. `sandbox-relay` joins both, and
serves `SandboxExec` only on its `moca-brain` address (`MOCA_RELAY_EXEC_ADDR`). The Docker engine
isolates its bridge networks from each other. **Under podman-compose the two networks are not
isolated**, so this separation does not hold there; the exec token still guards `SandboxExec`.
`moca-brain` uses a fixed subnet (`MOCA_BRAIN_SUBNET`, default `172.31.250.0/24`). Change it in
`.env` if that range collides with another network on your machine.

## Configuration

Set variables in `~/.serverless-harness/.env`, then run `docker compose up -d` again to apply
them. Every variable, with its default, is in the
[Configuration reference](../../reference/configuration.md). The services read the same
variables as the single-VM env files; only the addresses differ (`REDIS_URL=redis://redis:6379`,
`SH_RELAY_ADDR=sandbox-relay:<port>`).

What is specific to Compose:

- **Required:** `SH_RELAY_TOKEN`, `MOCA_RELAY_EXEC_TOKEN` and `SH_TURNS_PER_WORKER`.
  `docker compose` refuses to start without them. `install.sh` writes all three.
- **Ports:** `SH_PORT` (default `8080`) and `SH_CP_PORT` (default `8090`) are the host ports of
  the supervisor and the control plane, always bound to `127.0.0.1`. `SH_RELAY_PORT` (`9443`)
  moves the relay's attach port and the sandbox's dial address together. `MOCA_RELAY_EXEC_PORT`
  (`9444`) moves the relay's `SandboxExec` port and the supervisor's dial address together.
- **Network:** `MOCA_BRAIN_SUBNET` (`172.31.250.0/24`) and `MOCA_RELAY_BRAIN_IP`
  (`172.31.250.10`, which must stay inside that subnet).
- **Images:** `SH_HARNESS_IMAGE` and `SH_SANDBOX_IMAGE` default to
  `ghcr.io/rossoctl/moca{,-remote-worker}:latest`, published on every push to `main`.
- **Async turns:** `SH_ASYNC_DRAIN=1` runs turns submitted to the control plane's
  `POST /v1/sessions/{id}/turns` on the worker pool instead of over a held connection. It needs
  the `control-plane` profile. It shares `SH_TURNS_PER_WORKER` with plain `/turn`, so on a
  one-worker trial a queued turn and an interactive one compete for the same slot.
- **Detachable turns:** `SH_TURN_DETACH=1` is the default here. A `mocactl` turn outlives its
  client: quit mid-turn, reopen, resume the session, and the output is replayed, then streamed
  live. A turn nobody watches ends after `SH_TURN_DETACHED_MAX_S` (1800 s). A finished turn stays
  replayable for `SH_TURN_LOG_TTL_S` (86400 s).

**Model ids on a gateway.** `SH_MODEL` must pass two checks. The gateway's key must be allowed to
call the id (a 403 `team_model_access_denied` from the gateway means it is not). And, unless
`SH_MODEL_CUSTOM=1` is set, the id must be in the model registry the harness ships. Gateways often
use names the registry does not know. Set `SH_MODEL_CUSTOM=1` to send `SH_MODEL` to
`ANTHROPIC_BASE_URL` or `SH_MODEL_BASE_URL` as-is. Compose reads your shell's model variables
before `.env`, so unset any that point to a different gateway.

## Using mocactl: the control plane

`mocactl` needs a control plane for login, sessions, credentials and session tokens. That is the
`control-plane` profile. It needs one thing from you: a **GitHub OAuth app with device flow
enabled**. Device flow is off by default, and forgetting it is the most common first-run failure.

1. On GitHub, go to **Settings → Developer settings → OAuth Apps → New OAuth App**. Any homepage
   and callback URL will do; the device flow does not use them. Tick **Enable Device Flow**, then
   save. You need no client secret.
2. Install, or re-run the install, with its client ID:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/rossoctl/moca/main/deploy/compose/install.sh \
     | SH_GITHUB_CLIENT_ID=Ov23li... sh
   ```

3. Point `mocactl` at the control plane. It is the only URL you give it: the control plane
   advertises the harness (`GET /v1/discovery` returns `http://127.0.0.1:$SH_PORT`).

   ```bash
   mocactl --control-plane-url http://127.0.0.1:8090 login
   mocactl --control-plane-url http://127.0.0.1:8090 doctor
   mocactl --control-plane-url http://127.0.0.1:8090 run "hello"
   ```

**Each user brings their own credential.** Each user stores their own inference credential, and
`mocactl` onboarding asks for it. The control plane hands it to the harness per turn, as
`Authorization: Bearer` to the credential's endpoint, so it must be a token that endpoint accepts
as Bearer (for example, a gateway token). The operator's `ANTHROPIC_*` in `.env` still serves
plain, unauthenticated `curl /turn`.

**Operator-key fallback (opt-in).** For a one-key trial, uncomment these in `.env` and run
`docker compose up -d`:

```bash
SH_ALLOW_OPERATOR_FALLBACK=true
SH_OPERATOR_INFERENCE_TOKEN=<a Bearer token for the endpoint below>
SH_DEFAULT_INFERENCE_ENDPOINT=https://your-gateway.example
# Or, for an Anthropic API key (sk-ant-api…), which api.anthropic.com reads from x-api-key only:
#SH_OPERATOR_INFERENCE_TOKEN=sk-ant-api…
#SH_DEFAULT_INFERENCE_ENDPOINT=https://api.anthropic.com
#SH_OPERATOR_INFERENCE_HEADER=x-api-key
```

The control plane refuses to boot on a token, header and endpoint that cannot work together.
`docker compose logs control-plane` names the setting to fix. When the fallback is on, **every
user who has not stored a credential spends the operator's key.** It is off by default, and
`install.sh` never turns it on.

**Where credentials live.** The control plane uses the file credential store
(`SH_CREDENTIAL_STORE=file`) on the `moca-credentials` named volume. Each user has one file of
ciphertext sealed under `SH_CREDENTIAL_KEK`. Credentials survive `docker compose down && up`. They
do not survive `down -v`, which removes the volume, or the loss of `.env`, which holds the KEK.
**Never change `SH_CREDENTIAL_KEK` or the signing keypair on a stack that has users.** A new KEK
makes every stored credential unreadable, and a new signing key invalidates every live token. The
file store is for this single-host trial. For a VM deployment, use the Vault store
(`SH_CREDENTIAL_STORE=vault`, see [`packages/control-plane`](../../../packages/control-plane/README.md)).

**Auth on the supervisor.** The supervisor checks session tokens against
`SH_SESSION_TOKEN_PUBLIC_KEYS`, and reaches the control plane at `http://control-plane:8080`. It
refuses a token that is present but invalid, even with `SH_REQUIRE_AUTH=false`. That is why both
sides' keys must come from the same `install.sh` run. Set `SH_REQUIRE_AUTH=true` in `.env` to
require a session token for every turn, which turns plain `curl /turn` off.

## Upgrading

Re-run `install.sh` (the same `curl … | sh` line). It fetches the current `docker-compose.yml`,
keeps your `.env`, adds any credential the new stack requires, pulls the current images and runs
`docker compose up -d`. Do not run a bare `docker compose pull && docker compose up -d` instead: it
runs the new images under the old compose file, which may lack a setting the new images need (an
older file does not pass the relay `MOCA_RELAY_EXEC_TOKEN`, and the relay refuses to boot without
it).

## What the trial does not claim

- **Persistence, but no backup.** Redis keeps sessions on the `moca-redis` named volume with AOF
  on, and the control plane keeps credentials on `moca-credentials`. Both survive
  `docker compose down && up`. Nothing backs them up, migrates them across a Redis image change,
  or bounds their growth.
- **No offline login.** Login goes through GitHub's device flow, so it needs internet access and
  an OAuth app.
- **No hardening.** The single VM's systemd sandboxing does not apply here. Containers run as uid
  1000 with Docker's defaults, and sandbox egress is not filtered.
- **No network separation under podman-compose** (see [What runs](#what-runs-and-the-one-constraint-on-its-shape)).
- **One sandbox.** To add another, copy the `sandbox` service with a new `SANDBOX_ID`. Replicas
  would share one id and collide on one `sh:sandbox:records` entry.
- **No microVM tier.** The [microVM tier](microvm-tier.md) needs a Linux host with KVM and
  systemd.

## Tear it down

```bash
cd ~/.serverless-harness && docker compose down      # stop; sessions and credentials survive
cd ~/.serverless-harness && docker compose down -v   # stop and delete both volumes
```

To remove everything, run `docker compose down -v`, then delete `~/.serverless-harness`.
