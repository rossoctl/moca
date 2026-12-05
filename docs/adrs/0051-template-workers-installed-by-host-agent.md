# ADR-0051: The template host agent installs workers with control-plane-signed worker tokens; personal templates draw on an admin-set memory allowance

- **Status:** Proposed <!-- Proposed → Accepted → Superseded by ADR-NNNN / Deprecated -->
- **Date:** 2026-12-04
- **Deciders:** MOCA team
- **Spec:** [`../specs/2026-12-04-self-serve-templates-without-an-operator-design.md`](../specs/2026-12-04-self-serve-templates-without-an-operator-design.md)
- **Refines:** the [template lifecycle design](../specs/2026-11-03-template-lifecycle-and-provenance-design.md)
  §6.1 ("it installs none"; the worker id from the image digest), §6.2 (quotas; "never placed by
  evicting a leased build") and §6.3 ("never stopped under a live sandbox").
- **Issues:** rossoctl/moca#1139, #1130, #1146.

## Context

Self-serve templates are built and registered without an operator, but they don't run without one.
A registered build's worker needs a relay credential that only `setup.sh` can mint (a random token
per worker id, in the `moca-relay-sandbox-tokens` Secret), and a root install on the host that built
it. So every new build needs an operator, and users testing templates stall at
`activate --wait`.

Removing that step makes a second problem urgent. Every active template holds real memory: its
worker locks the snapshot's whole memory file, guest RAM plus about 128 MiB, whether or not a command
runs. Today's quotas count templates and leases, not memory, and a lease on a shared template costs
the same as one on a private template. Nothing nudges users toward shared templates, which cost one
worker however many people use them.

Facts that shape the choice:

- The relay already holds the control plane's Ed25519 public key (`SH_SANDBOX_TOKEN_PUBLIC_KEYS`),
  and checks worker credentials only when a worker attaches.
- The host agent already runs as root, holds a per-host bearer, and calls `install-host.sh` for
  uninstalls.
- The control plane can't see whether a command runs on a worker; the host can.

## Decision

We will let the host agent install a registered build's worker itself. Its credential is a
**worker token** the control plane signs with its existing key (`moca-worker+jwt`: one worker id,
host and build, 7-day expiry), issued only to the host that built the build (the control plane's
own claim record, not the host's inventory), and checked by the relay at attach. Each store-built
build gets its own worker id. Operator-installed workers and their static tokens are unchanged.
Auto-install is opt-in.

We will gate who may make templates with an admin-set **memory allowance** per user
(`quota.memoryMib`, 0 = not enabled; with auto-install on, no allowance reads as 0). A user's personal templates count against
their owner's allowance while active, whoever uses them. Templates an admin **promotes** to
system-wide, and the deployment's built-in ones, count against nobody. They are placed first, and may
stop an idle personal worker to make room. The worker itself confirms it is idle (no Exec in flight, no
lease-mode VM) and stops taking new Execs in the same step, so a running command is never cut off.

### Alternatives considered

- **The control plane writes random tokens into a Secret the relay mounts.** No new token format,
  but it needs Kubernetes write rights for the control plane, a second writer beside `setup.sh`,
  and about a minute of Secret sync per install.
- **One credential per host that admits any worker id the host runs.** The relay would need a live
  map from hosts to worker ids from the control plane. More moving parts for the same trust.
- **Keep operator installs and only automate the paperwork** (e.g. `template-register.sh` driving
  `setup.sh`). Still needs an operator per build, which is the problem.
- **Count leases, as today, with lower limits.** Doesn't tell an 8 GiB template from a 512 MiB one,
  and keeps charging users for shared templates.
- **Evict any leased worker when memory is short.** Cuts off running work. Rejected: the worker must
  confirm it is idle.

## Consequences

- Positive: a user an admin has enabled goes from an image to a running sandbox with no operator
  step. A host needs one bundle, written once; nothing is per template.
- Positive: memory use is bounded per user by what the admin grants, and sharing is the cheap path.
- Negative / accepted cost: a worker token stays valid until it expires (7 days at most), even after
  a retire. A deny list is not built; the TTL and the host bearer bound the exposure.
- Negative / accepted cost: a personal template can be stopped between commands to make room. Its
  workspace stays, and its next command waits for a cold start (`409 template_not_active`).
- Negative / accepted cost: on an existing deployment, turning auto-install on also turns template
  creation off for everyone an admin hasn't given an allowance, and their existing templates can't
  be activated until they have one (or are promoted). The operator gate is what's being removed, so
  the allowance takes its place from the same moment.
- Negative / accepted cost: the control plane's signing key now also admits workers. It already
  admits Exec callers, so a compromise of it was already total.
- Follow-up owed: the worker, relay, control-plane and agent changes in the order the spec gives
  (§8.3; its prerequisites #1134, #1137 and #1147 have merged); docs; an installer for the host
  itself (#1143).

---

_Assisted-By: Claude (Anthropic AI) <noreply@anthropic.com>_
