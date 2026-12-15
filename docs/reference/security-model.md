---
sidebar_position: 2
---

# Security model

> **Preview.** The security model is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [What is not protected](#what-is-not-protected).

This page says what each Moca Sandbox component holds, who can reach it, and what is and is not
enforced. To report a vulnerability, see [`SECURITY.md`](../../SECURITY.md). What a user sees is
in [Isolation and data handling](../sandbox/concepts/isolation.md). The checklist for operators is
[Hardening](../operate/sandbox-service/hardening.md).

## Read this first

1. **Only enrolled subjects can log in.** The control plane runs the `sandbox` route profile, which
   checks enrollment at login and at every refresh
   ([Who can log in](users-and-roles.md#who-can-log-in)).
2. **Users share KVM hosts.** A user's code sits on a KVM host that other users' sandboxes may run
   on, so users should push no secrets.
3. **The installer token is admin-equivalent** (see [Identity and roles](#identity-and-roles)).
   Treat it as you treat a settings admin's login.

## Components

Moca Sandbox is deployed as a control plane on the `sandbox` route profile, the relay, Redis and
KVM hosts that run `microvm-worker` ([Install Moca Sandbox](../operate/sandbox-service/install.md)).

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
- **How the worker runs.** Each VM is launched under the jailer (chroot and cgroup). The worker's
  unit (`sbx-worker@.service`) has no `User=`, so the worker runs as root.

The control plane has no rate limiting; its only cap is the request body size (64 KiB by default).

## Authentication and authorization

### Tokens

All JWS and refresh tokens are issued by the control plane; the relay gets only public keys, so a
compromised relay can verify tokens but not mint them. No credential travels in a token. The
sandbox, set-mode and installer tokens are listed in
[Users, enrollment and roles](users-and-roles.md#credentials-and-their-lifetimes).

| Token         | Scope              | Lifetime                       | Notes                                                                                                                                                                                                                                                                                                                                                              |
| ------------- | ------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API token     | `api`              | 15 minutes (default)           | Stateless and never revoked, so its lifetime is the revocation latency                                                                                                                                                                                                                                                                                             |
| Refresh token | opaque (`mrt_...`) | 30 days idle, 90 days absolute | Stored hashed in Redis, except that during the grace window the grace key holds the **plaintext** successor so a replay can be answered: anyone who can read Redis sees each new refresh token for up to 30 seconds (`SH_REFRESH_REUSE_GRACE_SECONDS`, capped at 300). Rotates on every use; replaying a superseded token after the grace revokes the whole family |

Tokens are EdDSA (Ed25519) JWS. Another user's sandbox or template answers 404, never 403, so ids
cannot be probed.

### Identity and roles

A user is `github:<numeric id>` from the GitHub device flow, or `oidc:<sub>` from an OIDC provider. `admin` comes from
`SH_ADMIN_SUBJECTS` or, on a control plane with a template store (`SH_PROVENANCE_DIR`), from an API grant on
`/v1/subjects`. Without a store, a token's roles are those of `SH_ADMIN_SUBJECTS` (read at boot) at its mint or refresh;
with one, the router replaces them on every request with the subject's roles now, so a grant or revoke takes effect at
the next request. Only an admin named in `SH_ADMIN_SUBJECTS`, or the installer token (`SH_INSTALLER_TOKEN`), may
change enrollment or roles. The installer token can grant the admin role
(`PUT /v1/subjects/{subject}/roles/admin`), so it reaches admin powers in one indirect step, through that subject's
own login: treat it as admin-equivalent. With a template store, an admin administers templates, the template policy
and quotas. See
[Users, enrollment and roles](users-and-roles.md).

### Relay tokens

Attach is fail-closed: an empty or missing token never admits. The expected token is, in order, a file in
`SH_RELAY_TOKEN_DIR`, then `SH_RELAY_TOKEN_<id>`, then `SH_RELAY_TOKEN` (not for a template-worker id
with worker tokens on: see [Worker tokens](#worker-tokens)). Workers attach on one listener; callers
use `SandboxExec` on a separate one. A holder of a worker's attach token can attach under that id
while it is not attached, and would then receive the Execs routed to it.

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
  the template-worker shape (`^sbx_[a-z0-9_]+_[0-9a-f]{12}$`), so a holder of the shared token
  can't attach under an agent-installed worker's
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

## Stored credentials

A user stores a credential for a service once (`mocactl sbx credentials add`,
`PUT /v1/credentials/{name}`), and the proxy on the KVM host adds it to the requests for that
service on the way out ([Use credentials](../sandbox/how-to/egress-credentials.md)).

1. The API is write-only: nothing reads a value back.
2. A credential is sealed with AES-256-GCM under the first key of `SH_CREDENTIAL_KEK`, with the
   subject and name as authenticated data, so a relabelled ciphertext fails to open.
3. Inside the sandbox, tools see only a placeholder.

The store is a file store on the control plane's volume, or Vault, where the value is still sealed
under the KEK ([Guest egress and credentials](../operate/sandbox-service/guest-egress.md)). To
rotate the KEK, see [Rotating the credential KEK](../operate/sandbox-service/runbook.md#rotating-the-credential-kek).

## Transport security

| Hop                                    | Encryption                                                                                                                                                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client to control plane (OpenShift)    | An **edge** Route: TLS ends at the router, plaintext to the pod                                                                                                                                                                              |
| Client to relay exec (OpenShift)       | TLS on its Route. Without `SBX_EXEC_TLS_CERT/KEY` the certificate is self-signed, and the control plane hands it to clients ([Lifetimes, tokens and certificates](../operate/sandbox-service/settings.md#lifetimes-tokens-and-certificates)) |
| External KVM host to relay (OpenShift) | TLS 1.2 or later through a sidecar; opt in with `RELAY_TLS=true` and `RELAY_CA_FILE`. Without `SBX_ATTACH_TLS_CERT/KEY` the certificate is self-signed and ships in every worker bundle                                                      |
| Components to Redis                    | Plaintext TCP                                                                                                                                                                                                                                |

## Audit and logging

The control plane records credential writes and refresh-token decisions in a Redis stream, with
names and ids but never secret values. Errors leave the control plane as opaque codes. The relay
writes one JSON audit line per sandbox Exec
([Status and the audit lines](../operate/sandbox-service/runbook.md#8-status-and-the-audit-lines)).

## Supply chain

Every GitHub Action is pinned to a commit SHA, and Dependabot covers actions, npm, Docker and Go modules. Pull requests
run dependency review (informational: it does not block), Trivy in filesystem mode, CodeQL, ShellCheck and hadolint on
the root `Dockerfile` only. Scorecard runs weekly. Images are pushed to `ghcr.io/rossoctl/*` and **are not signed or
attested**.

## What is not protected

- **Users share KVM hosts.** A user's code sits on a KVM host that other users' sandboxes may run
  on, so users should push no secrets.
- **The installer token is a standing credential**, admin-equivalent, with no expiry.
- **A worker's token gives its holder that worker's Execs**: the commands and workspaces of its
  build's sandboxes ([Worker tokens](#worker-tokens)).
- **No rate limiting** on the control plane.
- **Redis traffic is plaintext**, and anyone who can read Redis sees each new refresh token during
  its grace window.
- **Images are not signed or attested.**
