---
sidebar_position: 2
---

# Security model

> **Preview.** The security model is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [Not enforced on any tier](#not-enforced-on-any-tier).

This page says what each Moca component holds, who can reach it, and what is and is not enforced,
for both Moca Harness and Moca Sandbox. To report a vulnerability, see
[`SECURITY.md`](../../SECURITY.md); for a checklist, see [Hardening](../operate/day-2/hardening.md).

## Read this first

1. **With `SH_REQUIRE_AUTH` not set to `true`, anyone who can reach port 8080 can run Moca Harness turns on the
   operator's model credential.** `X-SH-Subject` does not identify an unauthenticated caller: the header is read only
   for the `subject_conflict` check when a token is present. Compose defaults to `false` and passes the operator's
   `ANTHROPIC_*` variables into the supervisor, so adding the control plane does not close this. The single-VM template
   and the Kubernetes manifest set it to `true`. `MOCA_TENANCY=multi` refuses to boot unless it is `true`, but no
   shipped deployment sets `MOCA_TENANCY`.
2. **Every shipped deployment runs credential "direct" mode.** The control plane returns the user's real model key to
   the supervisor's worker for the length of a turn, so a worker process shared between users holds every concurrent
   user's key. "Placeholder" mode needs an injector (`SH_INJECTOR_CONFIGURED=true`), and none is shipped.
3. **A Moca Harness control plane lets any identity log in.** On the `harness` route profile (the default), anyone
   with a GitHub account (or an identity from the configured OIDC provider) who can reach it can log in and create
   sessions; enrollment gates only sandboxes and templates. If the operator fallback is on, any such user can spend
   the operator's key. The `sandbox` profile (Moca Sandbox) admits only enrolled subjects, checked at login and at
   every refresh ([Who can log in on each route profile](users-and-roles.md#who-can-log-in-on-each-route-profile)).
4. **Container sandboxes do not isolate sessions or users from each other** (see [Isolation](#isolation-by-tier)).

## Components and what they hold

| Component              | Holds                                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supervisor and workers | Redis URL (with a password on Kubernetes only); the relay exec token; the exchange token; the control plane's **public** keys; a user's real model key for the length of a turn (direct mode). Compose also holds the operator's `ANTHROPIC_*` |
| Control plane          | The Ed25519 signing key, the credential KEK ring, the exchange token, the operator's inference token (not wired on Kubernetes), sealed user credentials, refresh-token hashes, the ownership index, config bundles, the audit stream           |
| Relay                  | The sandbox attach token(s), the exec token, the Redis password (Kubernetes only)                                                                                                                                                              |
| Container sandbox      | The attach token. Not the exec token, the Redis password or the control-plane keys                                                                                                                                                             |
| Redis                  | Sessions, ownership, sandbox records (which decide where a turn executes), leases, hashed refresh tokens, audit streams, bundles                                                                                                               |

Tool commands run in a sandbox with an explicit environment that strips the worker's own settings
(`SANDBOX_TOKEN`, `RELAY_ADDR`, `RELAY_TLS`, `RELAY_CA_FILE`, `SH_*`, `MOCA_*` and others; any other `RELAY_`-prefixed name is not stripped). But commands run as the same Unix user as the sandbox
worker, so assume a command can read the worker's token through `/proc`. The
container tier uses one shared attach token, so a compromised container sandbox holds the credential for all of them.

### Who can reach what (Kubernetes)

| Port                  | Reachable from                                                                                                                                                                                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supervisor 8080       | No pod (no ingress rule). Port-forward and, on OpenShift, the TLS sidecar over loopback bypass the policy                                                                                                                                                                                           |
| Supervisor admin 8081 | **Any pod in `moca`**, and on the single-namespace OpenShift target (`ocp-single`) also the **sandbox** pods, because that overlay removes the separate namespaces. Bound to all interfaces so the kubelet can probe it; unauthenticated; `/metrics` echoes an allowlisted slice of the environment |
| Control plane 8080    | The supervisor pods; on OpenShift also the router. The whole listener, including `/internal/credentials`, is exposed through the Route; that route is protected only by the exchange bearer                                                                                                         |
| Relay attach 9443     | Pods labelled `app=moca-sandbox` in `moca-sandbox`                                                                                                                                                                                                                                                  |
| Relay exec 9444       | The supervisor pods                                                                                                                                                                                                                                                                                 |
| Redis 6379            | Supervisor, relay and control plane, which share one password; with workload sandboxes, `moca-provisioner` as its own user, which may only `GET` workload records                                                                                                                                   |
| Sandbox               | No ingress. Egress to the relay, DNS, and the internet except private, CGNAT and link-local ranges                                                                                                                                                                                                  |

Default-deny applies in both directions in `moca`, `moca-sandbox` and `moca-credentials`. It only works on a CNI that
enforces NetworkPolicy; on one that does not, every row above is open. Because the three components share one Redis
password, a compromised worker could rewrite the ownership index, and whoever can write it can make another user's
session their own.

The control plane has no rate limiting; its only caps are the request body size (64 KiB by default, 12 MiB for config bundles) and the bundle byte quota (429 `bundle_quota_exceeded`). A credential's
`endpoint` is accepted as any absolute http(s) URL with no private-range check, and the supervisor's egress rule is
`0.0.0.0/0:443`, so a user-supplied endpoint could aim a worker at in-cluster port-443 targets.

## Moca Sandbox

Moca Sandbox runs a coding agent's commands for a user whose agent stays on their own machine. It
is deployed as a control plane on the `sandbox` route profile, the relay, Redis and KVM hosts that
run `microvm-worker` ([Install Moca Sandbox](../operate/sandbox-service/install.md)).

- **Who can use it.** Only enrolled subjects: by the settings (`SH_ALLOWED_SUBJECTS`,
  `SH_ADMIN_SUBJECTS`) or, with a template store, through `/v1/subjects`
  ([Users, enrollment and roles](users-and-roles.md)).
- **Who can run code in a sandbox.** Only its owner. A sandbox token is minted only for the owner and
  is short-lived ([Credentials and their lifetimes](users-and-roles.md#credentials-and-their-lifetimes));
  no admin can mint one for another user's sandbox.
- **What a command can do.** Each command runs in a fresh Firecracker microVM by default, with no
  network device. A template with egress reaches only the hosts the operator allowlisted, through a
  proxy on the KVM host, which adds a stored credential to requests on the way out; the guest sees
  only a placeholder. The VM holds no tokens and none of the user's files except those pushed to it.
  A [lease mode](../sandbox/how-to/lease-mode.md) keeps the guest between commands, if the
  deployment allows it.
- **What it does not protect.** A user's code sits on a KVM host that other users' sandboxes may
  run on, so users should push no secrets.

What the user sees is in [Isolation and data handling](../sandbox/concepts/isolation.md). The relay,
worker and control-socket rules below apply to Moca Sandbox's workers as well.

## Authentication and authorization

### Tokens

All JWS and refresh tokens are issued by the control plane; the data plane gets only public keys, so a compromised harness can verify
tokens but not mint them. No credential travels in a token. Moca Sandbox's tokens, the turn grants and the
installer token are listed in [Users, enrollment and roles](users-and-roles.md#credentials-and-their-lifetimes).

| Token          | Scope                       | Lifetime                       | Notes                                                                                                                                                                                                                                                                                                                                                              |
| -------------- | --------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API token      | `api`                       | 15 minutes (default)           | Stateless and never revoked, so its lifetime is the revocation latency                                                                                                                                                                                                                                                                                             |
| Session token  | `turn:write`, carries `sid` | 5 minutes (default)            | Re-minted per session                                                                                                                                                                                                                                                                                                                                              |
| Refresh token  | opaque (`mrt_...`)          | 30 days idle, 90 days absolute | Stored hashed in Redis, except that during the grace window the grace key holds the **plaintext** successor so a replay can be answered: anyone who can read Redis sees each new refresh token for up to 30 seconds (`SH_REFRESH_REUSE_GRACE_SECONDS`, capped at 300). Rotates on every use; replaying a superseded token after the grace revokes the whole family |
| Exchange token | shared bearer               | none                           | Used by workers to call `/internal/credentials` and `/internal/turn-credentials`; compared in constant time. One value for the whole deployment, so any holder can resolve the credential of any session or queued turn it can name an id for                                                                                                                      |

Tokens are EdDSA (Ed25519) JWS with `aud: harness`. A session token for one session cannot drive another
(`session_mismatch`), and an `X-SH-Subject` that differs from the token's subject is refused (`subject_conflict`). A
present but invalid token is refused even when `SH_REQUIRE_AUTH` is off. The `/workloads` routes require an API
token regardless. Reads of run status verify the token locally and do not consult the control plane, so a deleted
session's token can still read run status until it expires.

### Identity and roles

A user is `github:<numeric id>` from the GitHub device flow, or `oidc:<sub>` from an OIDC provider. `admin` comes from
`SH_ADMIN_SUBJECTS` or, on a control plane with a template store (`SH_PROVENANCE_DIR`), from an API grant on
`/v1/subjects`. Without a store, a token's roles are those of `SH_ADMIN_SUBJECTS` (read at boot) at its mint or refresh;
with one, the router replaces them on every request with the subject's roles now, so a grant or revoke takes effect at
the next request. Only an admin named in `SH_ADMIN_SUBJECTS`, or the sandbox or combined
profile's installer token (`SH_INSTALLER_TOKEN`), may change enrollment or roles. The installer token can grant the admin
role (`PUT /v1/subjects/{subject}/roles/admin`), so it reaches admin powers in one indirect step, through that subject's
own login: treat it as admin-equivalent. On the harness profile an admin can list another
user's sessions (`?owner=`) and delete any config bundle, and with a template store it also administers templates, the
template policy and quotas. It does not bypass session ownership. See
[Users, enrollment and roles](users-and-roles.md). Another user's session answers 404, never 403, so ids cannot be probed.

### Relay tokens

Attach is fail-closed: an empty or missing token never admits. The expected token is, in order, a file in
`SH_RELAY_TOKEN_DIR`, then `SH_RELAY_TOKEN_<id>`, then `SH_RELAY_TOKEN` (not for a template-worker id
with worker tokens on: see [Worker tokens](#worker-tokens)). The exec token is required, the relay refuses
to boot if it equals any sandbox token, and the exec listener is separate (loopback on a VM, the brain network in
Compose, a cluster service on Kubernetes). Container sandbox ids contain dashes, so they use the shared token. Anyone
holding it can attach under any id that is not currently attached and advertise its own tier label, and would then
receive the executions routed to that id.

With `MOCA_ATTACH_PUBLIC_KEYS` set, the `moca.dev/workload` and `moca.dev/owner` labels are trusted: the relay sets them
only from a signed `moca-attach+jwt` attach token, and strips them from every `Hello` admitted by a relay token. The
token is per workload: it admits only ids `<wl>-<ordinal>` with the ordinal below its `n`, and its `exp` is required;
the relay refuses an expired one and closes an attach stream when its token expires. Model code inside a workload
sandbox can read that workload's token, so it can register an absent ordinal of the same workload until `exp`; that
reaches no other workload or user. The tier and capability labels a sandbox sends are still not trusted. Selection
keeps workload runs on sandboxes whose workload and owner labels both match the run's, keeps other runs off them,
and the relay refuses an Exec whose `workload` does not match its sandbox's. That
check catches routing bugs, not a compromised worker: the worker fills in the field. The relay ignores a sandbox
caller's `workload` field, so its Exec is refused on every workload sandbox: by design, sandbox
callers cannot reach workload sandboxes.

### Worker tokens

This applies to Moca Sandbox's template workers. With `SH_WORKER_TOKENS=1` on the control plane and the relay (off by default; `deploy/sbx/setup.sh`
sets it with `SBX_TEMPLATE_AUTO_INSTALL=1`),
a store-built worker can attach with a worker token instead of a static relay token.
It is a `moca-worker+jwt` signed with the sandbox signing key and verified by the relay with
`SH_SANDBOX_TOKEN_PUBLIC_KEYS`, so no new key is added. Its own `typ` and audience
(`moca-relay-worker`) keep it apart from the sandbox and set-mode tokens: it can't run an Exec or
set a mode, and they can't attach a worker.

- **Who can obtain one:** only a template host, with its own bearer
  (`POST /v1/hosts/{host}/workers/{worker}/token`), and only for the worker of a registered store
  build that host built (the build's claim, the control plane's own record, so listing another
  host's build in an inventory gets nothing) and still holds. Never for a declared template's
  worker, and never for a worker id not named from its build's handle (`W.id`). Each issue is
  audited as `worker_token_issued` with its `jti`, never the token. A compromised host can
  therefore impersonate the workers of builds it built, which it already runs as root, and no
  other.
- **What it admits:** one worker id, the token's `sub`, which must equal the id in the `Hello`.
  That gives its holder the Execs routed to that worker: the commands and workspaces of that
  build's sandboxes, the same as a stolen static token today.
- **Expiry:** 7 days by default (`SH_WORKER_TOKEN_TTL_SECONDS`, 1 hour to 30 days), checked only at
  attach with the relay's 30 s leeway. No timer closes a stream when the token expires, so an
  attached worker keeps its stream, as with static tokens.
- **Revocation:** there is no deny list. Retiring or rejecting a build stops new tokens for its
  worker at once, and dropping a host from `SH_TEMPLATE_HOSTS` revokes its bearer, so it can't
  renew. A token already issued stays valid until it expires: the TTL bounds the exposure.
- **The shared fallback is closed:** with worker tokens on, `SH_RELAY_TOKEN` never admits an id of
  the template-worker shape (`^sbx_[a-z0-9_]+_[0-9a-f]{12}$`), so the holder of the shared token
  (the container sandbox, on the combined profile) can't attach under an agent-installed worker's
  id first and lock the real one out. A worker with a static token (its `SH_RELAY_TOKEN_DIR` file,
  or `SH_RELAY_TOKEN_<id>`) is an operator's and is admitted only by that token: an unreadable
  token file counts as one, so the attach fails closed and the worker token is never tried. A
  refusal logs a fixed reason, never the token.
- **The agent installs as root, from its own values.** With template auto-install on, the host
  agent (root, as it already is for builds and uninstalls) obtains the token and runs
  `install-host.sh --agent`, which runs only what an operator's install would run. Every value comes
  from the host itself: the snapshot from the host's own template record of that build and worker,
  never a path the control plane sends; the worker settings from the host bundle
  (`/etc/sbx/host-agent/worker-defaults.env`, `relay-ca.crt`) the operator copied. The only thing
  taken from the control plane's answer is the token, checked for a three-part JWS shape and
  written 0600 to `/etc/sbx/workers/<worker>.token`, never to argv or a log. The agent never
  installs over or re-tokens an operator's worker.

### The worker's control socket

Each Moca Sandbox template worker serves one local call for the host agent, used to stop an idle
personal worker that a system-wide template needs room for.

- **Root only, local only.** It is a unix socket, `/run/sbx/workers/<worker>/control.sock`, mode
  0600, in the unit's own runtime directory (0700). The worker refuses to listen when that
  directory is a symlink, is owned by anyone but root or the worker, or is open to group or other.
  Nothing listens on the network for it, and no token is involved: reaching the socket means being
  root on the host, which the host agent already is.
- **One call.** `POST /drain-if-idle` is the only route (any other path is `404`, any other method
  `405`), with short read and write timeouts. Under the pool's lock, a worker that runs no command
  and holds no lease-mode VM marks itself draining and answers `{"drained":true}`; any other answers
  `{"drained":false,"inFlight":<n>,"leaseVMs":<n>}` and changes nothing.
- **It can only make a worker refuse work, never run any.** A drained worker refuses each new Exec
  (`worker_stopping:`) until it is stopped, or for 30 s, after which the drain undoes itself. The
  call takes no input, runs no command, and reads or writes no workspace. Its worst misuse, by
  someone already root on the host, is to make an idle worker turn Execs away for 30 s at a time.
- **A worker without it** (installed before it, with no `SH_CONTROL_SOCKET`) has no listener at all;
  the agent then reads it as busy, so it is never stopped to make room.

## Model credentials

1. A user stores a credential (`PUT /v1/credentials/{name}`). The API is write-only: nothing reads a value back.
2. It is sealed with AES-256-GCM under the first key of `SH_CREDENTIAL_KEK`, with the subject and name as
   authenticated data, so a relabelled ciphertext fails to open.
3. On each turn the worker verifies the session token locally, then calls `/internal/credentials` with the exchange
   bearer. The control plane checks the session's owner and returns the credential for that turn.
4. An async turn is different: there is no session token at dequeue, so the worker presents the turn
   id it read off the queue to `/internal/turn-credentials` with the same exchange bearer. The
   control plane resolves the credential NAME recorded on the turn, after checking the turn is
   claimable and its session still exists and still belongs to the same owner. No credential and no
   bearer token is ever written to the work queue. Under `MOCA_TENANCY=single` this returns the real
   key. Under `MOCA_TENANCY=multi` it returns short-lived grants instead: the worker spends the
   inference grant at the control plane's inference listener and never holds the key. The sandbox
   grant has no redeemer yet, so an async turn's egress is not isolated.
5. The worker puts the key in the request headers only; its environment holds a constant sentinel. If the control
   plane is unreachable the turn fails; there is no fallback to the environment.
6. Under `MOCA_TENANCY=multi` the worker also scrubs every ambient provider credential from its environment at boot.

Stores: Kubernetes Secrets (one per user, in `moca-credentials`; only the secret field is sealed, while the kind,
consumer, destination, binding and endpoint sit in plaintext annotations), a file store (0700 directory, 0600 files,
single host), or Vault (the value is still sealed under the KEK; `VAULT_ADDR` may be plain `http://`; not wired by
`setup-vm.sh`). Encryption of etcd at rest is not configured by this repository.

The operator fallback is off by default, needs a token and a default endpoint or the control plane refuses to boot, and
applies only to a session created with no credential name. Each use is audited as `operator_fallback_used`. On Kubernetes the switch
(`SH_ALLOW_OPERATOR_FALLBACK`) is wired but the token (`SH_OPERATOR_INFERENCE_TOKEN`) is not, so enabling it makes the
control plane refuse to boot.

### Where secrets live

| Path       | Control-plane keys and tokens                                                                                                                                                      | Relay and Redis                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Kubernetes | One Secret, `moca-mu1`, holding all four values, so anyone who can read secrets in `moca` reads the signing key and the KEK; files at 0400 in the pods                             | Secrets via `secretKeyRef`; `requirepass` in a config file, not argv |
| Single VM  | Root-only files (0700 directory, 0600 files) loaded with `LoadCredential=`; all three units run as the same user, so a supervisor compromise reads the control plane's credentials | Plain `EnvironmentFile` lines (0640)                                 |
| Compose    | Environment variables from `.env` (written under `umask 077`)                                                                                                                      | Environment variables; Redis has no password                         |

`setup.sh` on Kubernetes passes secrets on stdin, not argv, and never rotates them. The control-plane keys are generated in a pod
whose log holds them for a few seconds; if `setup.sh` is killed the pod can be left behind (delete it).

## Isolation by tier

|                        | Container (Kubernetes)                                                                                                                                                | Container (single VM)                                                                                                                                                                            | Container (Compose)                                       | MicroVM                                                                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process isolation      | Non-root uid 1001, all capabilities dropped, no privilege escalation, default seccomp, no service-account token; root filesystem **not** read-only; memory limit only | A podman container; **no** `--cap-drop`, `--read-only`, security options or limits                                                                                                               | A container; no capability, filesystem or resource limits | A Firecracker microVM per `Exec`, launched under the jailer (chroot and cgroup; the same uid/gid as the worker, which is root with the shipped unit) |
| Network                | NetworkPolicy: relay and public internet; private, CGNAT and link-local blocked (including cloud metadata)                                                            | Dedicated `isolate=strict` network; an input firewall drops traffic to the host except the relay port and DNS. **Forwarded traffic is untouched**: the internet and cloud metadata are reachable | Own network, routed to the internet                       | **No NIC**, no DNS: the guest cannot reach any network                                                                                               |
| Host service hardening | Pod Security `restricted` on the namespaces                                                                                                                           | systemd units with `ProtectSystem=strict`, `NoNewPrivileges`, a syscall filter                                                                                                                   | n/a                                                       | The `microvm-worker` unit has no `User=` and none of those directives; it runs as root                                                               |

### Not enforced on any tier

- **Sessions on one sandbox share a Unix user and filesystem.** The per-session directory is a naming convention, not
  a boundary, and the worker ignores the workspace key. Sandbox selection has no owner filter, so two users' sessions
  can land on the same container.
- **Egress is open** to the internet on every container path, and there is no credentialed-egress proxy.
- **No per-session grants.** Anyone holding the relay exec token can target any workspace key, including on the
  microVM tier, where the workspace key is the session id but is not bound to a user.
- **Workspaces are reclaimed.** Idle reclaim deletes a workspace; the next turn is told (`workspace_reset`, reason
  `reclaimed`), but the files are gone.

### Not built yet

Signed per-session sandbox grants, a credentialed-egress proxy for harness sandboxes, owner-bound shared sandboxes and
bundle ACLs are not built. What is built: separate exec and attach tokens, the environment allowlist, the
ambient-credential scrub, a turn that fails when no sandbox is available, refusal of a caller-supplied `tenant`, and,
under `MOCA_TENANCY=multi`, inference grants for async turns. A [workload](../harness/how-to/workloads.md#own-sandboxes)
can also have sandboxes only its owner's runs use.

If your users do not trust each other, run a separate deployment, or at least a separate sandbox set, per trust
domain.

### One process, many sessions

A worker serves many sessions, so process-wide state matters. The harness takes identity from the verified token on
every request, runs Pi with extensions, context files and skills switched off, and pins four pieces of process-wide Pi
state with tests rather than refactoring them, and leaves a fifth (`fileMutationQueues`) unchanged. Known residual hazards: a write error in the output guard
would exit the whole process (pinned unreachable in server mode), the project-settings trust gate defaults to open, and
a settings lock can busy-wait for up to about 200 ms. The worker's sentinel assignment to `ANTHROPIC_API_KEY` is also
process-wide, though it is the same constant for every caller. One subject cannot take every turn slot: the worker caps
each authenticated subject at `SH_TURNS_PER_SUBJECT` in-flight turns (default half the per-worker cap S), answering
`subject_quota_exceeded` with `Retry-After`; the count is per worker, so the host-wide bound is `cap/S`.

## Transport security

| Hop                                    | Encryption                                                                                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client to supervisor (OpenShift)       | TLS by a ghostunnel sidecar behind a **passthrough** Route; server-side TLS only, no client certificates; a self-signed fallback certificate is generated if you do not supply one |
| Client to control plane (OpenShift)    | An **edge** Route: TLS ends at the router, plaintext to the pod                                                                                                                    |
| Client to anything else                | Plaintext HTTP. On a VM the supported access is an SSH tunnel or a firewall allowlist; an allowlist sends tokens and credentials in clear                                          |
| Supervisor to control plane            | **Plaintext HTTP** on every path. This hop carries the exchange bearer, the session token and, in direct mode, the real model key                                                  |
| Supervisor and sandboxes to relay      | Plaintext gRPC in-cluster, on the VM host and in Compose                                                                                                                           |
| External KVM host to relay (OpenShift) | TLS 1.2 or later through a sidecar; opt in with `RELAY_TLS=true` and `RELAY_CA_FILE`. Not available on other targets                                                               |
| Components to Redis                    | Plaintext TCP                                                                                                                                                                      |

The supervisor must be reached at layer 4 only. An Ingress, edge Route or mesh sidecar in front of it defeats the
per-connection hand-off and the turn cap; that is a correctness constraint, not a confidentiality one.

## Audit and logging

The control plane records credential issuance, the operator fallback, session create and delete, credential writes,
bundle uploads and refresh-token decisions in a Redis stream, with names and ids but never secret values. Errors leave
the control plane as opaque codes. See [Observability](../operate/day-2/observability.md#the-audit-stream).

## Supply chain

Every GitHub Action is pinned to a commit SHA, and Dependabot covers actions, npm, Docker and Go modules. Pull requests
run dependency review (informational: it does not block), Trivy in filesystem mode, CodeQL, ShellCheck and hadolint on
the root `Dockerfile` only. Scorecard runs weekly. Images are pushed to `ghcr.io/rossoctl/*` and **are not signed or
attested**. The harness image has no `USER` line (the manifests impose non-root), uses floating base tags and includes
`kubectl` for the control plane's K8sSecretStore on Kubernetes. Redis and the OpenShift TLS sidecar are pinned by digest; the harness and
remote-worker images are `:latest` unless you pass `--image` (harness) and `--sandbox-image` (remote worker; the
VM uses `SANDBOX_IMAGE`). Valkey is digest-pinned only in the Kubernetes manifests; the VM and Compose use
`valkey/valkey:9-alpine` by tag.
