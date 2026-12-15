# Moca security gaps: what to fix first

A read-only review of the moca code and docs at commit
[`7d7d941f`](https://github.com/rossoctl/moca/commit/7d7d941f6642cca49c62d21ca439c7cfc1af190a)
(2026-12-07). Links point at that commit so line numbers stay stable.

**Companion:** [`2026-12-07-identity-review.md`](2026-12-07-identity-review.md) is the fuller review
of the identity layer, written against `60acd81e`, an ancestor of this note's commit. Where a
section below overlaps it, the section says so and keeps only what it adds; where the two describe
the same risk, that document's wording is the record. The findings it does not cover at all — the
turn-credentials exchange, the Redis login forgery, multiple KVM hosts, delete semantics — are
this note's to own.

The review judges each gap on its merits. It ignores the fact that several are already
scheduled for SBX0 increment 3, and asks which ones need architectural changes early.

> **Caveat.** Some findings come from reading the code and have not been tested. They are
> marked _(inferred, untested)_.

---

## The big picture

Moca has three layers:

- **The control plane** knows who users are and issues them tokens.
- **The relay** passes messages along.
- **The workers** (sandboxes and microVMs on KVM hosts) actually run user code.

The core problem is that **the workers don't check anything**. They run every command the
relay sends them. So the relay, and anyone holding certain shared passwords, has full power
over every user's workspace.

The project's own security notes say so:
[`docs/notes/sandbox-security-review.md` L131-132](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/notes/sandbox-security-review.md#L131-L132):
_"a relay that is compromised can run anything in any workspace on its workers."_

Most of the original bullet points are the same problem seen from different angles.
Underneath them is one open design question:

> **How does a worker know a request is legitimate, and how does the system know a worker
> or host is who it claims to be?**

---

## Two problems not on the original list (these rank highest)

### 1. A shared password plus a turn ID returns a user's real API key

**What happens.**

- `/internal/turn-credentials` returns a user's model-provider key. In multi-tenant mode it
  returns a grant instead.
- It asks only for a password held by the control plane and the harness's supervisor
  (`SH_EXCHANGE_TOKEN`) plus a turn ID. It doesn't require a token signed by the user.
- Turn IDs sit in the `leaf-queue` Redis stream, readable by the harness's leaf worker. The
  KVM remote workers cannot read them: they have no Redis client.

**Why it matters.**

- It breaks ADR-0033's rule that the exchange only answers for "the subject named in a
  signed token the harness cannot mint".
- On OpenShift, the control-plane route exposes every path, including `/internal/*`, to the
  internet. Only the shared password protects it.

**Where.**

- Route definitions: [`packages/control-plane/src/routes.ts` L457-505](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/routes.ts#L457-L505)
- The turn-ID exchange: [`packages/control-plane/src/turn-exchange.ts` L69-112](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/turn-exchange.ts#L69-L112)
- The OpenShift route that exposes every path: [`deploy/k8s/overlays/ocp/routes.yaml`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/deploy/k8s/overlays/ocp/routes.yaml)

**Fix.**

- Full fix (architectural): give the exchange a per-session caller identity, as ADR-0033's
  Z1 per-session SVIDs would, instead of a shared password plus a turn ID.
- Quick partial fix: keep `/internal/*` off the public OpenShift route, so the exchange is
  reachable only from inside the cluster.

### 2. Redis can be used to forge logins _(inferred, untested)_

**What happens.**

- Redis is the shared database, and it stores login state: refresh-token records.
- The control plane, the relay, the supervisor and the harness all use **the same Redis
  password**. The KVM remote workers have no Redis client at all.
- The harness is the party that matters here: ADR-0010 requires a binding store "the
  harness cannot write", and this is that store.
- So anything that can write to Redis could plant a fake login record for any user, admins
  included. The control plane would then issue it real, validly signed tokens.

**Why it matters.**

- ADR-0033 bounds the internal exchange to "the subject named in a **signed** token the
  harness cannot mint". A Redis writer can assert a subject the harness itself may not
  mint.

**Where.**

- Refresh records stored in plain Redis: [`packages/control-plane/src/refresh-redis.ts` L54, L144](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/refresh-redis.ts#L54)
- Shared Redis URL in the control plane, the relay, the supervisor and the harness: [`deploy/k8s/base/control-plane.yaml`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/deploy/k8s/base/control-plane.yaml), [`deploy/k8s/base/relay.yaml`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/deploy/k8s/base/relay.yaml), [`deploy/k8s/base/supervisor.yaml`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/deploy/k8s/base/supervisor.yaml), and the harness's own stores ([`harness/src/sandbox-lease.ts`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/harness/src/sandbox-lease.ts), [`harness/src/pool-records.ts`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/harness/src/pool-records.ts), [`harness/src/leaf-result-store.ts`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/harness/src/leaf-result-store.ts))
- Related ADRs: [ADR-0010 identity spine](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0010-identity-spine.md), [ADR-0033 multi-user control plane](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0033-multi-user-control-plane.md), [ADR-0039 rotating refresh tokens](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0039-rotating-refresh-tokens.md)

**Fix.**

- Full fix (architectural): move identity data (refresh records, the ownership index, turn
  records) to a store only the control plane can write. The alternative is to have the
  control plane sign those records so they can't be forged.
- Quick partial fix: a separate Redis user per component. The provisioner already has one.

---

## The original bullets, in plain terms

### Workers aren't authorized per execution / a compromised relay can run anything anywhere

These are the same issue. Messages from the relay to a worker carry no proof of who asked
for them. The worker sees "run `X` in workspace `Y`" and does it.

**What this allows.**

- **A compromised relay can run anything in anyone's workspace.** It can also use that
  user's GitHub credentials, because the egress proxy picks whose credentials to inject from
  the workspace name, and the relay chooses that name.
- **One shared password on the harness side reaches every sandbox and workspace**
  (`MOCA_RELAY_EXEC_TOKEN`). The setup scripts generate it, but the relay's single-listener
  shape makes it the only control: a deployment that copies a dev value has no isolation
  between sandboxes at all.
- **The SBX path is better, but only partly.** The relay checks a signed token on every
  call. That token is tied to one sandbox, not one command, and can be reused for up to an
  hour. The worker never sees it.

**Where.**

- The relay-to-worker messages carry no credential field: [`proto/sandbox/v1/sandbox.proto` L72-116](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/proto/sandbox/v1/sandbox.proto#L72-L116)
- The worker runs whatever arrives: [`remote-worker/internal/session/loop.go` L662-700](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/remote-worker/internal/session/loop.go#L662-L700)
- The microVM worker checks only the workspace name's format: [`remote-worker/internal/vmpool/workspace.go` L17-30](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/remote-worker/internal/vmpool/workspace.go#L17-L30)
- The relay checks the sandbox token, and the worker doesn't: [`packages/sandbox-relay/src/sandbox-caller.ts` L579-590](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/sandbox-relay/src/sandbox-caller.ts#L579-L590)
- The shared harness password is the only control on the relay's single listener ("every
  sandbox can reach SandboxExec, and only a secret exec token keeps it out"): [`packages/sandbox-relay/src/main.ts` L134-162, L571-573](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/sandbox-relay/src/main.ts#L571-L573)
- Planned fix: [MI1 spec §8.2](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/specs/2026-09-28-moca-multi-user-isolation-design.md#L554-L565), [ADR-0050](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0050-multi-tenant-egress-in-moca-egress-first.md), [egress credentials spec, Phase 2](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/specs/2026-10-26-sbx-egress-credentials-design.md#L543-L569), [ADR-0042](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0042-sbx0-sandbox-service-on-sandbox-v1.md)

**Why this gets harder every release.**

- **The planned slot is already gone.** The specs plan a `grant = 7` field on `Exec`, but
  field 7 was later used for `mode`. ADR-0050 now proposes field 14.
- **Other teams are building against the format.** Cortex already runs the conformance
  suite, and the format is meant for workers that outside parties bring.
- **The fix touches every component.** It changes the relay, the workers, the egress proxy,
  the control plane and the clients.
- **The harness needs its own permission slip.** Its per-turn grant (MI1 S2) is designed
  but unbuilt.
- **Checking a token isn't enough.** A compromised relay could still replay tokens it has
  seen. Tying a token to a single request has to be designed into the token format.

### How is foundational identity established? What is per-host mTLS?

**Users: solid.** They log in through GitHub or an OIDC identity provider. The control
plane then signs their tokens with an Ed25519 key.

**Machines: weak.** Every hop between machines is authenticated with a long-lived shared
password: an operator generates it once, it is copied to hosts by hand in a bundle, and it is
never rotated automatically. The repo has no workload identity of any kind: no SPIFFE, no client
certificates, no host attestation. [`docs/operate/harness/remote-sandboxes.md` L82-90](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/operate/harness/remote-sandboxes.md#L82-L90)
says outright: _"mTLS and SPIFFE identities are not implemented; the worker authenticates with a bearer token only."_

The identity review owns the design side of this question: Gap A (ADR-0010 specifies SPIFFE, the
tree contains none), §1.7 (the relay's unencrypted listeners, one-way TLS, the sidecar that does
not check clients, #441), §3.5 (what SPIFFE would cost with Firecracker) and proposals 6 and 19.
**Per-host mTLS** itself is a one-line backlog item — each KVM host gets its own certificate, so
the relay can tell hosts apart — and nothing about it is designed or built
([SBX0 spec L88 and L1053](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/specs/2026-10-15-sbx0-internal-sandbox-service-design.md#L1053), [ADR-0042 L131](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0042-sbx0-sandbox-service-on-sandbox-v1.md#L131), [`remote-worker/DESIGN.md` L242-243](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/remote-worker/DESIGN.md#L242-L243)).
What follows is the part the identity review does not record.

**What is in place today.**

- **The worker token's `host` field is never checked**: [`packages/sandbox-relay/src/sandbox-auth.ts` L104-127](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/sandbox-relay/src/sandbox-auth.ts#L104-L127)
- **The first worker to connect with an ID wins**: [`packages/sandbox-relay/src/relay.ts` L492-515](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/sandbox-relay/src/relay.ts#L492-L515)

**What this allows.**

- **A stolen worker password works from any machine.** An attacker who connects while the
  real worker is restarting receives that worker's users' commands and file contents.
- **On the container tier, sandboxed code may be able to read the worker's password**,
  because both run as the same OS user _(inferred, untested)_.

### Multiple KVM hosts

Multiple hosts already work on the SBX path:

- each host has its own passwords;
- the control plane spreads work across hosts;
- each host has its own interception certificate.

But the system **assumes every host is honest**:

- **A host's own report of what it runs is believed without checks.** That report drives
  where work is placed and which sandbox IDs are handed out. A lying host might be able to
  take over another host's workload _(inferred, untested)_.
  [`packages/control-plane/src/host-handlers.ts` L113-125](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/host-handlers.ts#L113-L125), [`activation.ts` L534-580](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/activation.ts#L534-L580)
- **Any host can claim any user's new build.** That gives it the build's worker tokens and
  its sandboxes' egress credentials.
  [`host-handlers.ts` L1177-1242](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/host-handlers.ts#L1177-L1242)
- **One cleanup password (`SH_JANITOR_TOKEN`) is copied to every host.** It can list every
  sandbox on every host: the endpoint answers `store.listAll` with no host filter. The
  spec matches the code — SBX0 §8.3 defines a single janitor token, and its per-host
  scoping is only the janitor script's own client-side filter, which a host can bypass by
  calling the API directly.
  [`deploy/sbx/setup.sh` L1812-1816](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/deploy/sbx/setup.sh#L1812-L1816), [`sandbox-handlers.ts` L4214-4232](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/sandbox-handlers.ts#L4214-L4232), [SBX0 spec §8.3](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/specs/2026-10-15-sbx0-internal-sandbox-service-design.md#L847-L861)
- **A sandbox with no attach binding keeps the `tier` label it sent.** `trustedLabels`
  strips the owner and workload labels unconditionally and sets `tier` from the signed
  binding when there is one, so the gap is limited to shared-pool sandboxes on a relay with
  attach keys. On that path a weaker worker can still advertise the stronger isolation tier
  and draw in sessions that need it.
  [`relay.ts` L222-243](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/sandbox-relay/src/relay.ts#L222-L243)
- Background reading on single-host scope:
  - [ADR-0034](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0034-vm-process-manager-socket-handoff.md) ("round one is single-host")
  - [ADR-0051](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/adrs/0051-template-workers-installed-by-host-agent.md)
  - [self-serve templates spec](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/specs/2026-12-04-self-serve-templates-without-an-operator-design.md)

### Immediate revocation and releasing disk on delete

Deleting a sandbox doesn't take effect right away.

- **Its access token keeps working until it expires**: 15 minutes by default, up to an hour.
  No token can be revoked except refresh tokens.
  [`sandbox-config.ts` L111-115](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/control-plane/src/sandbox-config.ts#L111-L115); the project accepts this as a known limit in the [SBX0 spec L477-482](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/specs/2026-10-15-sbx0-internal-sandbox-service-design.md#L477-L482)
- **The "stop" message to the worker is best-effort.** If it isn't answered, it is retried
  only every 15 minutes. The worker keeps its list of deleted workspaces in memory, so it
  forgets them when it restarts.
  [`remote-worker/internal/vmpool/release.go`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/remote-worker/internal/vmpool/release.go)
- **A deleted lease sandbox's VM can keep running until its lease expires.** A per-`Exec`
  command is cancelled within one token lifetime plus the leeway (at most 15.5 minutes by
  default), but a lease VM's bound is its lease: 5 minutes idle by default, up to 8 hours
  at the maximum. The API delete sends only the best-effort stop above; ending the lease
  first (`sandbox_deleted`) is what `mocactl sbx rm` does that the API delete does not.
  [SBX0 spec §5.4 L477-482](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/specs/2026-10-15-sbx0-internal-sandbox-service-design.md#L477-L482), [`remote-worker/internal/vmpool/config.go` L65-69](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/remote-worker/internal/vmpool/config.go#L65-L69), [`packages/mocactl/src/sbx/commands.ts` L1039-1048](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/packages/mocactl/src/sbx/commands.ts#L1039-L1048)
- **Cached GitHub credentials stay usable for up to 300 seconds (60 by default).**
  [`remote-worker/internal/egress/cpcreds.go` L20-22](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/remote-worker/internal/egress/cpcreds.go#L20-L22)
- **Disk files are deleted but not wiped.** No path was found that lets the next user see
  the old data, because sandbox IDs are random and every disk starts fresh. So this mainly
  matters to someone with root on the host.
  [`remote-worker/internal/vmpool/workspace.go` L51-105](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/remote-worker/internal/vmpool/workspace.go#L51-L105)

### Is Vault implemented with SBX0?

**Only partly.** The identity review owns the design side: Gap C (the store accepts only a
static token, which proposal 15 replaces with Kubernetes or JWT authentication), Gap D (no
external key management; the signing key and the key-encryption key sit in plain etcd) and
proposals 15 and 16. It also records that Vault Transit "changes where the key lives" and
"is not a reason to remove this code". This note's own point: moving the KEK to Vault
Transit does not by itself fix the weakness, since the KEK would sit in a Secret in the
same namespace. What follows is what a deployment meets:

- **The shipped setup can't start it:**
  - nothing writes the token file;
  - there is no Vault Agent;
  - the network policy blocks traffic to an internal Vault;
  - nothing migrates existing credentials from the file store.

  [`egress-credentials-vault/patch-control-plane.yaml`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/deploy/k8s/overlays/ocp-sbx/egress-credentials-vault/patch-control-plane.yaml), [runbook L659-681](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/operate/sandbox-service/runbook.md#L659-L681)

- **The good news.** Sandboxes never see these credentials, only a placeholder, and neither
  does the relay. See [`docs/reference/security-model.md`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/docs/reference/security-model.md).
- **A smaller issue** _(inferred, untested)_. Vault's key-value store keeps old versions,
  and the delete code doesn't destroy them. So deleted credentials stay recoverable.

Turning Vault on later is a configuration task, not a redesign.

---

## What to do, in order

### Decide now (design decisions; every release makes them harder)

1. **Give the turn-credentials exchange a per-session caller identity** — ADR-0033's Z1
   per-session SVIDs — so a shared password plus a turn ID is no longer enough to reach a
   user's model-provider key.
2. **Get login data out of the shared Redis**, or have the control plane sign it so it
   can't be forged. Quick partial fix: a separate Redis user per component.
3. **Design two things as one effort:** signed permission slips on relay-to-worker messages,
   and how workers and hosts prove who they are. This covers per-execution authorization,
   the compromised-relay problem, per-host mTLS and multiple hosts. Instant revocation and
   where the master key lives fit naturally into the same design.
   - As a first step, reserve the credential fields in
     [`sandbox.proto`](https://github.com/rossoctl/moca/blob/7d7d941f6642cca49c62d21ca439c7cfc1af190a/proto/sandbox/v1/sandbox.proto)
     now. Also fix the specs that still say `grant = 7`.

### Quick fixes for soon

- **Replace the shared harness password and the shared sandbox password with one per
  sandbox.** The code already has a mechanism for per-sandbox passwords.
- **Stop exposing `/internal/*` endpoints** on the public OpenShift route.
- **Give each host its own janitor password**, and limit what it returns to that host's
  workers.
- **Check build claims and placement against the control plane's own records** instead of
  each host's report, and extend the relay's tier labels to shared-pool sandboxes with no
  attach binding (bound sandboxes already get theirs from the signed binding).
- **Make deletes stick:**
  - end the VM on a server-side delete;
  - make workers remember deletes across restarts;
  - retry the stop message faster;
  - clear cached credentials on delete;
  - lower the maximum token lifetime.
- **Turn encryption on by default for relay connections** (`RELAY_TLS`), and require https
  in mocactl.

### Can wait

- Turning on Vault. Destroy old versions on delete when it is turned on.
- Wiping deleted disk blocks, or encrypting each sandbox's disk with its own key.
- Running more than one copy of the relay and control plane.

---

## Findings to confirm with tests

These come from reading the code and have not been tested:

- Forging a login by writing a refresh record to Redis.
- Sandboxed code on the container tier reading the worker's relay password through `/proc`.
- One host taking over another host's placement by misreporting what it runs.
- Vault's key-value store keeping deleted credentials as old versions.
