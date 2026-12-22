# MOCA — Milestone Registry

**This document is the source of truth for milestone numbering and status.** It supersedes the
milestone table in the parent research doc
(Zero-Trust, Multi-Agent Extensions §5, "M7–M12"),
whose numbering collided with the built work and was partly reframed by the June-26
credential-plane re-examination.

> Early specs (M1–M13, Z1–Z3, harness-lockdown and similar) cite research notes that lived in a parent
> monorepo and are not in this repository; those references are kept as plain text.

## Why a registry

Two work streams accreted overlapping `M`-numbers:

- The **built** harness work ran `M1–M7`.
- The **design-only** zero-trust credential plane (parent research doc) _also_ started at `M7`, and
  later specs (`m10-mcp-code-mode`, `m13-…-egress`) reused/diverged from the parent's numbers.

Net effect: `M7` meant two different things, `M10` meant two different things (the parent's MCP
_gateway_ vs. the spec that _superseded_ it with code-mode), `M13` was self-labeled "provisional,"
and the June-26 harness specs had no number at all.

**Resolution:** freeze the built track as **Phase 1 (`M1–M7`)**; give the credential plane its own
**Phase 2 (`Z`-prefix)**. No spec files are renamed — dated, descriptive filenames stay, so existing
cross-references keep working. Pre-existing `M10`/`M13` labels are recorded here as **aliases**.

---

## Phase 1 — Decoupled Harness (BUILT, frozen)

The decoupled scale-to-zero pattern. These are done and referenced across commits, memory, and
`EXPERIMENTS.md`. **Frozen — do not renumber.**

| ID  | Title                                           | Spec                                                                                                       |
| --- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| M1  | Redis session backend                           | [`2026-06-16-m1-redis-session-backend-design.md`](2026-06-16-m1-redis-session-backend-design.md)           |
| M2  | `K8sSandboxClient` (Pi Operations → remote pod) | [`2026-06-17-m2-k8s-sandbox-client-design.md`](2026-06-17-m2-k8s-sandbox-client-design.md)                 |
| M3  | Persistent in-pod channel                       | [`2026-06-17-m3-persistent-channel-design.md`](2026-06-17-m3-persistent-channel-design.md)                 |
| M4  | Knative serverless wrapper (`runTurn`)          | [`2026-06-17-m4-knative-serverless-wrapper-design.md`](2026-06-17-m4-knative-serverless-wrapper-design.md) |
| M5  | Compaction-checkpoint fast path + budget voter  | [`2026-06-23-m5-compaction-checkpoint-design.md`](2026-06-23-m5-compaction-checkpoint-design.md)           |
| M6  | Experiments E2/E5 (`@sh/experiments`)           | [`2026-06-24-m6-experiments-design.md`](2026-06-24-m6-experiments-design.md)                               |
| M7  | Cluster experiments E1/E3/E4                    | [`2026-06-25-m7-cluster-experiments-design.md`](2026-06-25-m7-cluster-experiments-design.md)               |

> **Collision note:** Phase-1 `M7` (_cluster experiments_, built) is **not** the parent doc's `M7`
> (_egress/identity spine_, design). The latter is now **Z1** below.

---

## Leaf-Session Backend (BUILT)

The MVP leaf-session contract and the three pipeline archetypes it was tested against
([Pipeline Archetypes](2026-06-26-pipeline-archetypes-requirements.md)) — all shipped. These realize
the [Capability Charter](2026-06-26-leaf-session-backend-capability-charter.md) §5 MVP core and §8
promote-post-MVP (human-gate, cron trigger). They are the **MVP/charter track**, distinct from the
`M`-numbered built harness (Phase 1) and the `Z`-numbered credential plane (Phase 2).

| Slice                                                                                                                | Spec                                                                                               | PR(s)    |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------- |
| MVP leaf-session invocation contract (run-to-completion, structured output, volume envelope) + gate-7 durable resume | [`2026-06-26-mvp-leaf-session-contract-design.md`](2026-06-26-mvp-leaf-session-contract-design.md) | #10, #11 |
| Async leaf completion (KEDA `ScaledJob` + Redis Streams queue, done-marker)                                          | [`2026-06-27-async-leaf-completion-design.md`](2026-06-27-async-leaf-completion-design.md)         | #12      |
| Scheduled leaf dispatch (cron trigger on-ramp, Archetype C)                                                          | [`2026-06-28-scheduled-leaf-dispatch-design.md`](2026-06-28-scheduled-leaf-dispatch-design.md)     | #13      |
| Human-gate (gate-while-idle, Archetype B)                                                                            | [`2026-06-28-human-gate-design.md`](2026-06-28-human-gate-design.md)                               | #14      |

All three archetypes (A parallel-fan-out, B human-gate, C scheduled) from the evidence base are now
built. Hardening hygiene across these is tracked in
[`2026-06-28-registry-hardening-hygiene-design.md`](2026-06-28-registry-hardening-hygiene-design.md).

---

## Two-tier Rearchitecture (`P`-prefix)

The [two-tier FS-free harness epic](https://github.com/rossoctl/moca/issues/49): split
the fleet into an FS-free **harness** (agent brain — credentials, model loop, network I/O only) and a
durable **sandbox** (sole filesystem/syscall surface). Started as "run Archetype-A on OpenShift"; the
OCP RWX pain turned out to be a _symptom_ of harness filesystem I/O, not the problem. Distinct from
the `M`-numbered built harness (Phase 1) and the `Z`-numbered credential plane (Phase 2): this is an
**architecture** track, dependency-ordered `P1 → P2 → P0′ → P3`.

| ID       | Title                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Status                                                                                         | Spec / issue                                                                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1**   | **FS-free harness** — leaf envelope + human-gate off the filesystem (inline + Redis); sandbox working set `emptyDir` → agent-sandbox `Sandbox` CR durable PVC                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **design ✅**                                                                                  | [`2026-07-02-p1-fs-free-harness-design.md`](2026-07-02-p1-fs-free-harness-design.md) (#45)                                                                             |
| **P2**   | **Shared sandbox pool + routing** — N distinct `Sandbox` CRs (per-sandbox RWO copy, no RWX), harness-side pick + Redis leases, ref-pinned lazy converge, static-N config knob                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **design ✅**                                                                                  | [`2026-07-02-p2-shared-sandbox-pool-design.md`](2026-07-02-p2-shared-sandbox-pool-design.md) (#46)                                                                     |
| **P0′**  | OpenShift deployment of the FS-free harness — **P1 slice** (single durable RWO sandbox on OCP 4.20.8, full leaf smoke via Route)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | **design ✅**                                                                                  | [`2026-07-02-p0prime-ocp-fs-free-deployment-design.md`](2026-07-02-p0prime-ocp-fs-free-deployment-design.md) (#47)                                                     |
| **P3**   | **Sandbox sharing-ratio experiments** — measure the per-sandbox concurrency knee (→ `KAGENTI_SANDBOX_CAP`) and derived provisioning ratio N on runc; E6 saturation curve + E7 converge contention (delivers the deferred P2 live mixed-ref validation); in-cluster git-daemon substrate; Kind-dev → OCP-authoritative                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | **built ✅** (PR #58, OCP PR #61)                                                              | [`2026-07-03-p3-sandbox-sharing-ratio-experiments-design.md`](2026-07-03-p3-sandbox-sharing-ratio-experiments-design.md) (#48)                                         |
| **P3.1** | **E6 workload-parameterized sandbox-load** — replace the trivial marker-check leaf with real Archetype-A code-review variants (L0/L1/L2); report N as a curve over per-leaf sandbox work (not one optimistic number); raise `max-scale`, warm baseline, multi-sample, sustained-decline `detectKnee`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | **design ✅**                                                                                  | [`2026-07-03-e6-workload-parameterized-sandbox-load-design.md`](2026-07-03-e6-workload-parameterized-sandbox-load-design.md) (#62)                                     |
| **P4**   | **MicroVM sandbox tier** — one ephemeral microVM per `Exec` behind the unchanged `Attach` wire contract, warm-standby-provisioned so VM creation never sits inside a request; `microvm-worker` + `vmpool`, one additive `workspace_key` proto field. Delivers **E10** lifecycle primitives + **E11** density/replenishment ceiling. The "no nested KVM" infra gate is retired by EC2 nested virt (Feb 2026) + P6's VM substrate. gVisor/Kata arms still deferred                                                                                                                                                                                                                                                                                                                                                                                                                                                | **implemented** (verified 2026-09-30; limits #277, #274, #338 in the [MicroVM tier page][p4t]) | [`2026-09-09-p4-microvm-sandbox-design.md`](2026-09-09-p4-microvm-sandbox-design.md); [ADR-0035](../adrs/0035-per-exec-microvm-warm-standby.md) (#57)                  |
| **P4.1** | **MicroVM egress transport** — reaching **Z5**'s credentialed-egress proxy from a Firecracker guest that has **no network device**: vsock hop (`CID 2:1025` → `<jail>/run/v.sock_1025`), one **shared** host proxy replacing RC1 Profile B's per-sandbox sidecar (density: Σ PSS 0.41 GB for 128 VMs), caller identity behind an interface whose first implementation is the jail socket path — a scoped, tier-local discharge of **Z1** for this one hop. Queried KB and long-term memory become Z5 allowlist destinations, so **no host filesystem mount** is needed. **E12** (guest-initiated vsock across restore) answered yes (2026-09-22)                                                                                                                                                                                                                                                                | **implementing — transport + core (MI1 S4 without S2)**                                        | [`2026-09-15-p4-1-microvm-egress-transport-design.md`](2026-09-15-p4-1-microvm-egress-transport-design.md)                                                             |
| **P5**   | **Multi-session harness isolation** — N concurrent Pi sessions per process made provably isolated: per-request subject (`X-SH-Subject`) → inert placeholder, no ambient credential in server mode, fail-closed; the other four #220 globals **pinned by reachability tests, not refactored** (no `pi-fork` change)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | **design ✅**                                                                                  | [`2026-09-06-p5-session-isolation-design.md`](2026-09-06-p5-session-isolation-design.md) (#220); [ADR-0032](../adrs/0032-per-request-subject-no-ambient-credential.md) |
| **P6**   | **VM process manager + session mux** — the deferred deployment-model slice, off Kubernetes: `sh-supervisor` hands accepted **sockets** to a pool of multiplexing `sh-worker` processes, never touching a response byte; #55 overload as admission control. Delivers **E8** density + **E9** deployment comparison                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | **implemented**                                                                                | [`2026-09-08-p6-vm-process-manager-design.md`](2026-09-08-p6-vm-process-manager-design.md); [ADR-0034](../adrs/0034-vm-process-manager-socket-handoff.md)              |
| **P6.1** | **P6 on Kubernetes** — the P6 process model (supervisor + forked workers, relay, Redis, MU1 control plane, `remote-worker` container sandboxes) as Kubernetes workloads on Kind and OpenShift: namespaces + NetworkPolicy replace `isolate=strict`/nftables, L4-only supervisor ingress (ghostunnel + passthrough Route on OCP). A substrate, **not** the Knative path RA1 deprecates. Slice 1 of epic #426; P4 attach (#424) and tier/affinity (#425) follow                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **implemented**                                                                                | [`2026-10-02-p6-on-kubernetes-slice1-design.md`](2026-10-02-p6-on-kubernetes-slice1-design.md) (#423)                                                                  |
| **P6.2** | **P6 on Kubernetes, slice 2: external P4 hosts.** A KVM host outside the cluster runs `microvm-worker` against the in-cluster relay through an L4 TLS sidecar behind a passthrough Route. The cluster issues the host's token, which the relay reloads from a mounted Secret without a restart. `RELAY_CA_FILE` in the workers. `setup-microvm.sh --remote`. Mixed tiers and several P4 hosts: P6.3. Slice 2 of epic #426                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **implemented**                                                                                | [`2026-10-04-p6-on-kubernetes-slice2-design.md`](2026-10-04-p6-on-kubernetes-slice2-design.md) (#424)                                                                  |
| **P6.3** | **P6 on Kubernetes, slice 3: sandbox tiers and session-to-sandbox affinity.** A session picks an operator-defined tier (`moca.dev/tier`) at creation; every turn stays in that tier and on the sandbox that served the previous turn (data-plane Redis affinity), waiting 503 for an absent sandbox for a grace period before a recorded in-tier fallback. Lifts the one-tier and one-P4-host limits on both the VM and Kubernetes paths. Slice 3 of epic #426                                                                                                                                                                                                                                                                                                                                                                                                                                                  | **implemented**                                                                                | [`2026-10-04-p6-on-kubernetes-slice3-design.md`](2026-10-04-p6-on-kubernetes-slice3-design.md) (#425)                                                                  |
| **P6.4** | **P6 async fan-out** — the Archetype A capability ADR-0041 left owed, replacing the removed KEDA drainer (#691): a drain loop **inside** the ordinary `--role=turn` worker sharing its `TurnCounter`, not a `--role=leaf` worker and not a second capacity budget; authenticated `POST /v1/sessions/{id}/turns {async:true}` → `202 {turnId}` replacing the unauthenticated data-plane route permanently (#687); a control-plane turn record as the single source of truth for state, with the queue carrying a turn id and nothing else; grants minted at dequeue; `MOCA_ASYNC_QUEUED_PER_OWNER` as the fan-out bound. Restores `@moca/work-queue` and `leaf-job-runner.ts` from `38aa2146` behind the existing interface. Scale-to-zero and queue-depth-driven capacity are dropped deliberately. M1 drain (`MOCA_TENANCY=single`) → M2 multi-tenant (needs MI1 S2 and `turn_exp`, unbuilt) → M3 `deploy/k8s` | **design — proposed**                                                                          | [`2026-11-05-p6-async-fan-out-design.md`](2026-11-05-p6-async-fan-out-design.md); [ADR-0047](../adrs/0047-p6-async-fan-out-in-worker-drain.md); epic #686 (#386)       |

[p4t]: ../operate/harness/microvm-tier.md#limits

> **Supersedes** the local un-pushed `docs/archetype-a-ocp-support` branch (NFS-RWX-for-harness):
> after P1 the harness mounts nothing, so the harness never co-mounts `/work`. Reference only.

> **P5 covers only the concurrency-safety half of #220.** The deployment-model change (KEDA
> `ScaledJob` → elastic pod pool, the pod-count/activation numbers, and #55's overload shift from
> pod-level to session-level) is a **separate slice** — now **P6**, on a non-Kubernetes substrate.
> End-to-end multi-tenancy additionally needs **per-subject resolution at the injector** — Z5's
> deferred per-user / RFC 8693 half, in `kagenti-extensions`. P5 is the strict prerequisite for that
> work (the injector cannot key on a subject the harness never sends) and claims no more.

---

## SandboxTransport (`ST`-prefix)

Make the sandbox reachable from **anywhere** by inverting connectivity: the sandbox worker dials
_out_ over one gRPC bidi stream (HTTP/2 on `:443`), a single-replica in-cluster relay bridges it to
the harness, and both paths land behind the existing `SandboxTransport` seam
(`KubectlTransport` local + `GrpcRelayTransport` remote). Extends the shared-sandbox model (P2) to
untrusted bring-your-own / NAT / on-prem / other-cloud sandboxes without touching the Pi loop,
session backend, or leaf queue. Contract is a **language-neutral Protobuf IDL** (`sandbox/v1`), not
a TypeScript interface.

| ID     | Title                                                                                                                                                                                                                                                                                   | Status        | Spec / issue                                                                                                                                                            |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ST** | **SandboxTransport — language-neutral remote sandbox exec over gRPC** — worker-dialed `Attach` stream, single-replica presence-only relay mirroring into the existing pool, `SandboxTransport` seam, Go reference worker; per-sandbox bearer token day-one (SPIFFE/mTLS additive later) | **design ✅** | [`2026-07-08-sandbox-transport-grpc-design.md`](2026-07-08-sandbox-transport-grpc-design.md) (#78); [ADR-0024](../adrs/0024-sandbox-transport-remote-exec.md); epic #89 |

> **Two build tracks, separate contributors.** The **backend** (TypeScript / in-cluster — proto,
> `SandboxTransport` seam + `KubectlTransport` rename, relay + `GrpcRelayTransport` + presence mirror:
> issues #84–#86) and the **worker** (Go / sandbox side — reference worker: #87) build in parallel
> off the shared `sandbox/v1` contract, joined by the integration + live gate (#88). This mirrors the
> Z2/Z3 (harness) vs. Z4/Z5 (sandbox) split. Implementation **plans are local-only** (`../plans/`,
> gitignored) and authored per contributor.

---

## Phase 2 — Zero-Trust Credential Plane (`Z`-prefix)

> **Roadmap anchor:** [Leaf-Session Backend Capability Charter](2026-06-26-leaf-session-backend-capability-charter.md) (evidence base: [Pipeline Archetypes & Requirements](2026-06-26-pipeline-archetypes-requirements.md)) tests the design against three independent agentic-pipeline archetypes and **reprioritizes** this track: the harness's core role is a **leaf-session backend for external orchestrators**. **Z1 (per-user identity) defers** until multi-tenant hosting; **Z6 _extras_ defer** — the core clean-context-subagent need (one archetype plans it) is met by a **re-entrant leaf-session contract**, not new machinery. Z3/Z5 stay "keep-light."
>
> **First buildable milestone:** [MVP Thin Slice — Leaf-Session Invocation Contract](2026-06-26-mvp-leaf-session-contract-design.md) (Archetype A) — proves an external orchestrator can dispatch N parallel, parameterized, run-to-completion leaf sessions with structured (volume-envelope) results, retry, and coverage audit, on scale-to-zero. Reuses M2–M6; defers the whole credential plane.

Principle (parent §2): _no component influenced by model output ever holds a raw secret._ Secrets
live only in identity-keyed egress points. Dependency-ordered:

| ID     | Title                                                                                                                                                              | Status                                      | Spec / source                                                                                                          | Alias                               |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| **Z1** | Identity spine — per-session SPIFFE bound to user; `CredentialInjector` interface; orchestrator + reconstruct-on-wake                                              | **design ✅**                               | [`2026-06-26-identity-spine-design.md`](2026-06-26-identity-spine-design.md)                                           | parent M7 (reframed)                |
| **Z2** | **Harness lock-down** — fail-closed redirection, secret-free container, default-deny egress, distroless, scoped RBAC; argues the harness needs **no** egress proxy | **design ✅**                               | [`2026-06-26-harness-lockdown-design.md`](2026-06-26-harness-lockdown-design.md)                                       | —                                   |
| **Z3** | **Inference injector** — shared provider-key chokepoint; multi-provider table, `x-sh-provider` routing, strip-then-set, mTLS, streaming, audit-only                | **design ✅** · mechanism superseded by RC1 | [`2026-06-26-inference-injector-design.md`](2026-06-26-inference-injector-design.md)                                   | parent M8                           |
| **Z4** | MCP code-mode in the sandbox (placeholder-swap; **supersedes** the parent's MCP _gateway_)                                                                         | design ✅                                   | [`2026-06-18-m10-mcp-code-mode-design.md`](2026-06-18-m10-mcp-code-mode-design.md)                                     | M10 (spec); parent M10 (superseded) |
| **Z5** | Generalized credentialed egress (sandbox forward proxy + baked CA; subsumes the parent's sandbox-credential milestone; generalizes Z4's mechanism)                 | design ✅ · static slice implemented by RC1 | [`2026-06-19-m13-generalized-credentialed-egress-design.md`](2026-06-19-m13-generalized-credentialed-egress-design.md) | M13; parent M9                      |
| **Z6** | Subagents — first-class child sessions; fresh-isolated default + `SandboxPolicy`; CoW workspace seed; `mail`/`subagent_*` log types                                | design (no spec yet)                        | parent research doc §3.4, §M11                                                                                         | parent M11                          |
| **Z7** | Validation — secret-leak red-team across all paths; multi-agent fan-out; blast-radius containment                                                                  | design (no spec yet)                        | parent research doc §M12                                                                                               | parent M12                          |

### Dependencies (Phase 2)

- **Z1** underlies everything (SPIFFE identities enable Z3's mTLS and Z4/Z5's per-workload scope).
- **Z2 ⇄ Z3** are a pair: the harness lock-down's "secret-free harness" (Z2 H4) depends on the
  injector (Z3) holding the provider key; Z3's enforceable network boundary depends on Z2's
  default-deny egress.
- **Z5 builds on Z4** (the sandbox egress generalizes MCP code-mode's placeholder-swap).
- **Z2/Z3** are the **harness** side; **Z4/Z5** are the **sandbox** side. They share the spine (Z1)
  but are independent to build.
- **Z6** composes on the same plane (each subagent = own identity/sandbox). **Z7** validates Z1–Z6.

---

## Multi-User Service (`MU`-prefix)

Turning the harness from a single-tenant deployment into a **multi-user service**: an authenticated
API, sessions owned by the user who created them, and per-user credentials. Its own track rather than
a Phase-2 `Z` id, because Phase 2 is the **zero-trust credential plane** — a security architecture —
while this is a **product surface** with its own consumers and compatibility obligations. The two
meet at the credential: `MU` needs per-user credentials today, and Phase 2 is how they eventually
stop being held by anything model-influenced.

| ID        | Title                                                                                                                                                                                                                                                                      | Status                  | Spec / decision                                                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MU1**   | **Multi-user control plane** — always-on trusted tier owning the authenticated `/v1` API, session-ownership index, per-user credential store, resource introspection; Ed25519 session token; per-turn credential exchange; composes with `P5` (§3.5)                       | **slice 1 implemented** | [`2026-09-08-multi-user-control-plane-design.md`](2026-09-08-multi-user-control-plane-design.md); [ADR-0033](../adrs/0033-multi-user-control-plane.md)    |
| **MU2**   | Tenant-labelled sandbox pool partition (request-scoped selector on the `/turn` path); `sandbox-egress` credential delivery; quotas and cost attribution; generic OIDC; owned schedules and runs                                                                            | planned                 | MU1 §10, §8.2                                                                                                                                             |
| **MU3**   | Injector-resolved per-user credentials — retires MU1's ADR-0033 divergence                                                                                                                                                                                                 | planned                 | MU1 §10; needs Z3/Z5 per-subject resolution in `rossoctl/cortex`                                                                                          |
| **MU1.1** | Long-lived client authentication (#395): rotating refresh tokens with reuse detection, 30-day idle / 90-day absolute login, 15-minute stateless API tokens, `mocactl auth token` / `logout [--all]`                                                                        | implemented             | [`2026-10-08-b14-long-lived-client-auth-design.md`](2026-10-08-b14-long-lived-client-auth-design.md); [ADR-0039](../adrs/0039-rotating-refresh-tokens.md) |
| **MU1.2** | One-line `mocactl` install: a bundled `mocactl.mjs` release asset (per release, plus a rolling `mocactl-edge` prerelease) and `scripts/install-mocactl.sh`                                                                                                                 | implemented             | [`2026-10-08-mocactl-installer-design.md`](2026-10-08-mocactl-installer-design.md)                                                                        |
| **MU1.3** | Per-session model selection behind one inference credential: a model catalog from the credential's endpoint (LiteLLM `/model/info`, Anthropic `/v1/models`), `model` on `POST /v1/sessions`, `PATCH /v1/sessions/{id}` to switch, `mocactl` `--option model=` and `/model` | implemented             | [`2026-10-14-per-session-model-selection-design.md`](2026-10-14-per-session-model-selection-design.md)                                                    |

### Dependencies (MU)

- **MU1 composes with `P5`**, which is merged as a design
  ([ADR-0032](../adrs/0032-per-request-subject-no-ambient-credential.md)) with implementation on a
  separate contributor's track. P5 reserved `Authorization` for "may this caller use the harness" —
  which is exactly MU1 — and carries _whose work it is_ in `X-SH-Subject`. MU1 supplies the tier that
  makes that subject **trustworthy** rather than asserted. MU1 §3.5 records the split and what MU1
  does if P5's implementation has not landed.
- **MU1 diverges from Z1 §2** by holding identity and credentials in one tier
  ([ADR-0033](../adrs/0033-multi-user-control-plane.md)); **Z3/Z5 retire that divergence** as MU3.
- **MU2 is _not_ gated on [#237](https://github.com/rossoctl/moca/issues/237).** That
  issue governs the **workload-addressed** pool selector; MU2's partition uses the **envelope**
  selector, which prompt leaves already honour (`run-leaf.ts:124-128`, reached at `:390`). MU2's real
  work is that the `/turn` path resolves a single pod (`run-turn.ts:57`) rather than leasing from the
  pool — see MU1 §8.2.

---

## Rosso Cortex Integration (`RC`-prefix)

Reframes the Phase-2 credential plane around **Rosso Cortex / AuthBridge** as the concrete injection
**and** control mechanism, and around the `#89` SandboxTransport seam — for a single-tenant, Kind-first
PoC. AuthBridge sits on both harness HTTP egress hops as one "egress control-plane, two deployment
profiles" pattern: a **shared** LLM gateway and a **per-sandbox** egress forward-proxy. This
**supersedes the mechanism** of Z3 and implements a **static single-tenant slice** of Z5 (per-user /
RFC 8693 deferred). Distinct from the `Z`-numbered plane it reframes — this is an **integration** track,
so it takes its own prefix rather than a linear `Z` id.

| ID      | Title                                                                                                                                                                                                                                                   | Status                                                                                            | Spec / decision                                                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **RC1** | **AuthBridge egress control-plane PoC** — shared LLM gateway (Profile A) + per-sandbox egress forward-proxy (Profile B); real static-cred `token-broker` injection + stubbed-judge SPARC/IBAC control; BYO sandbox stretch on the `ST` seam (ST5-gated) | **accepted ✅** (2026-07-14) · RC1-0/1/2/4 implemented (Kind + OCP); RC1-3 stretch deferred (ST5) | [`2026-07-10-authbridge-egress-control-plane-poc-design.md`](2026-07-10-authbridge-egress-control-plane-poc-design.md); [ADR-0025](../adrs/0025-authbridge-deployment-topology.md) |

---

## Repository Re-architecture (`RA`-prefix)

Planning for a phased migration onto the P4/P6 high-density substrate: rename,
split out an experiments repo, make P4/P6 primary, then **deprecate** (not remove) Kubernetes/
Knative/KEDA. Its own prefix rather than a `P`-numbered continuation, because — like `RC` and
`MU` — this is a different _kind_ of track (repository/product structure) than the `P`-track's
technical density work it depends on and packages for shipment.

| ID      | Title                                                                                                                                                                                                                                                                                                                            | Status                                                                                                                                                                                                                                                                                                                                                                                                               | Spec / issue                                                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **RA1** | **Density cutover & repository re-architecture** — repo rename to **MOCA** (Micro Orchestrator for Cloud Agents), split-out `moca-experiments` repo, P4/P6 made the primary deployment model, then K8s/Knative/KEDA **deprecated in place** (not deleted), elevated sandbox-transport adapter, design-only agent-runtime adapter | **Phases 1–2 executed** (rename PR #365; split 2026-09-25); **Phase 3's substance landed organically** (P6-on-K8s #426 slices 1–3, #348 CredentialStore — the README flip and the sandbox-transport extraction remain); **Phase 4 executing since 2026-10-11** — [ADR-0041](../adrs/0041-deprecate-knative-keda-deployment.md) deprecates the Knative/KEDA path (#338 remains open and is tracked there, not gating) | [`2026-09-24-ra1-density-cutover-and-repo-rearchitecture-design.md`](2026-09-24-ra1-density-cutover-and-repo-rearchitecture-design.md) |

## Multi-user Isolation (`MI`-prefix)

Making a P6 worker safe to hold sessions of **different users at once** on the Kubernetes-free
substrate, for the two things that are per-session: promoted config bundles (skills) and credentials.
Its own prefix because it cuts across three tracks at once — the `P` density track (P4, P4.1, P6), the
`MU` product track (MU1, MU2) and the `Z` credential plane (Z1, Z5) — and packages them into one
reviewable isolation claim rather than continuing any one of them.

| ID      | Title                                                                                                                                                                                                                                                                                                                                                      | Status                | Spec / decision                                                                                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **MI1** | **Multi-user isolation on the density substrate** — control-plane-signed per-session grants the worker carries but cannot mint; RFC 8693-shaped token endpoint; `moca-egress` (connection-bound credential injection, microVM and container tiers); bundle ownership, session binding and in-memory loading; per-subject container sandboxes; slices S1–S5 | **design — proposed** | [`2026-09-28-moca-multi-user-isolation-design.md`](2026-09-28-moca-multi-user-isolation-design.md); ADR with S2 (next free number) |

### Dependencies (MI)

- **MI1 S2 needs #348's Kubernetes-free `CredentialStore`**, and #348 must land with or after MI1 S1's
  environment allowlist (MI1 §10.3).
- **MI1 S4 absorbs P4.1's implementation (#277)** and amends P4.1 §12.2's proxy choice.
- **MI1 delivers part of MU2's scope** — `sandbox-egress` credential delivery and a subject-bound
  sandbox partition for the container tier — on the Kubernetes-free path; MU2 keeps quotas, OIDC and
  owned asynchronous runs.
- **Cortex replaces `moca-egress` only via MI1's conformance suite** (cortex#905, rescoped).

## Sandbox Service (`SBX`-prefix)

Offering the P4 microVM tier — a fresh Firecracker VM per command over a persistent workspace — as a
service that clients other than MOCA's harness use directly: coding agents on developers' laptops
(through MCP) and developers' own code (through `sandbox/v1`). Its own prefix because it packages the
`P` track's P4 tier as a product with its own identity and lifecycle, rather than continuing the
density work. The long-term multi-tenant design (SBX1) is exploratory and not in this repository.

| ID                                 | Title                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Status                                                                                | Spec / issue                                                                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **SBX0**                           | **A minimal sandbox service for an internal cohort** — the relay behind TLS in its own namespace; a control-plane `sandbox` route profile with explicit sandboxes and a per-sandbox Ed25519 token; `mocactl sbx` (push/pull, CLI, local MCP); no proto or worker change                                                                                                                                                                                                                    | **design — accepted (2026-10-20)**                                                    | [`2026-10-15-sbx0-internal-sandbox-service-design.md`](2026-10-15-sbx0-internal-sandbox-service-design.md); [ADR-0042](../adrs/0042-sbx0-sandbox-service-on-sandbox-v1.md); [user guide](../sandbox/user-guide.md) |
| **SBX0.2b**                        | **User-scoped egress credentials for `mocactl sbx` microVMs** — `moca-egress` TLS-intercepts only hosts the sandbox owner has a `sandbox-egress` credential for and overwrites the header; the guest keeps the inert placeholder. Phase 1 resolves by sandbox owner with a per-KVM-host bearer; phase 2 (owed) by the user's sandbox token on `Exec.grant`. File store on a PVC, Vault later; `mocactl sbx credentials`                                                                    | **implemented (phase 1)**                                                             | [`2026-10-26-sbx-egress-credentials-design.md`](2026-10-26-sbx-egress-credentials-design.md); [ADR-0046](../adrs/0046-sbx-egress-credentials-owner-lookup.md); prerequisite #623                                   |
| **SBX0.3**                         | **Opt-in lease mode for `mocactl sbx` sandboxes** — a warm guest between Execs with every process killed at the end of each Exec (level 1), or with only `process_start` processes surviving (level 2); unprivileged Exec uid; idle timeout, maximum duration with a hard grace limit; measured admission with reclaim; owner-only mode switch from `mocactl`; validated by E17                                                                                                            | **accepted (2026-12-01); level 1 allowed by default from v0.12.0**                    | [`2026-11-08-sbx-lease-mode-design.md`](2026-11-08-sbx-lease-mode-design.md); [ADR-0048](../adrs/0048-sbx-lease-mode.md); E17 (rossoctl/moca-experiments#21)                                                       |
| **Host failover**                  | **A sandbox survives the loss of its microVM host** — workspaces on a shared filesystem, templates built once and copied to every host, per-build ownership with an epoch, fencing by waiting out the filesystem's client session timeout; per-Exec continues on another host, lease and process mode fall back to per-Exec                                                                                                                                                                | **proposed (2026-12-22)**                                                             | [`2026-12-22-sbx-host-failover-design.md`](2026-12-22-sbx-host-failover-design.md); [ADR-0054](../adrs/0054-sbx-host-failover-shared-workspaces.md); rossoctl/moca#1438                                            |
| **Idle lifetime**                  | **A sandbox's lifetime counts idle time, not time since creation** — each activity mint moves `expiresAt` forward; the owner picks `idleLifetimeS` at create (default 7 days, at most 30); no hard maximum age; mints that run no command say `activity: false`; the worker's idle reclaim follows the maximum                                                                                                                                                                             | **implemented (v0.11.0)**                                                             | [`2026-11-16-sbx-idle-lifetime-design.md`](2026-11-16-sbx-idle-lifetime-design.md); [ADR-0042](../adrs/0042-sbx0-sandbox-service-on-sandbox-v1.md) (2026-11-16 revision); #770                                     |
| **Session templates**              | **Sandbox templates for agent sessions** — a session names a template (`--option sandboxTemplate=ID`); a worker advertises `moca.dev/template` from `SANDBOX_TEMPLATE`; a session with no template never lands on a templated worker; the harness runs the template's seed once                                                                                                                                                                                                            | **design — proposed**; implementation proposed for #731                               | `2026-10-30-session-sandbox-templates-design.md` (with #731); [templated P4 worker](../operate/harness/microvm-tier.md)                                                                                            |
| **Template lifecycle**             | **Template lifecycle, readiness and provenance** — self-serve: clients create, follow and activate their own templates, gated by policy profiles; onboarding and readiness states; a host agent building templates and starting their workers; activation by lease within quotas and a per-host active limit, never evicting a leased build; provenance records chained by digest in the control plane, verifiable offline; templates declared in the store; hosts declare their snapshots | **design — proposed**; implementation proposed in units #730, #736-#749               | `2026-11-03-template-lifecycle-and-provenance-design.md` (with #730, #736); onboarding guide `deploy/sbx/template-onboarding/GUIDE.md` (#753)                                                                      |
| **Enrollment and roles API**       | **Users and roles through the API** — admins enroll and unenroll subjects and grant and revoke the admin role through `/v1/subjects`, each a `member` or `role` provenance record; the bootstrap admins and allow list stay in settings; an optional expiry on an admin grant                                                                                                                                                                                                              | **design — proposed**; implementation proposed for #739                               | `2026-11-08-enrollment-and-roles-api-design.md` (with #739)                                                                                                                                                        |
| **Sandbox egress records**         | **A sandbox's egress through the API** — the KVM host's egress proxy already audits each connection with its sandbox id; the host agent ships them to the control plane, the owner or an admin reads `GET /v1/sandboxes/{id}/egress`, and the sandbox's end record names the log's digest                                                                                                                                                                                                  | **design — proposed**; implementation proposed for #752                               | `2026-11-08-sandbox-egress-records-design.md` (with #752)                                                                                                                                                          |
| **Subject trust for gate records** | **General-user self-serve for gated profiles** — a subject's own gate record is trusted for its own templates only (`benchmark-self` offline, `general-self` with the KVM host's allowlisted egress); attestation shown and recomputed from the policy; private until an admin trusts the record                                                                                                                                                                                           | **design — proposed**; implementation proposed for #738                               | `2026-11-08-subject-trust-gate-records-design.md` (with #738)                                                                                                                                                      |
| **Memory-aware placement**         | **Template workers placed by host memory** — the host agent reports available memory and memory pressure; placement starts a worker only if its build's memory (guest RAM plus overhead) fits above a floor, under `activeLimit`; never evicts                                                                                                                                                                                                                                             | **proposed**; implementation proposed for #744                                        | #744; the template lifecycle design                                                                                                                                                                                |
| **Cold-start pacing**              | **Template workers' cold starts paced and placed** — a host starts at most `SBX_START_CONCURRENCY` workers at once (each locks its whole memory file from disk), queued activations show their place; placement prefers a host already running the worker; an optional idle grace                                                                                                                                                                                                          | **proposed**; implementation proposed for #745                                        | #745; the template lifecycle design §6.5                                                                                                                                                                           |
| **Template auto-install**          | **Self-serve templates without an operator** — the host agent installs a registered build's worker with a control-plane-signed worker token (`moca-worker+jwt`), one bundle per host, egress on hosts with no curated worker (#1130); an admin enables users with a memory allowance (`quota.memoryMib`) charged to a personal template's owner; promoted (system-wide) templates are free, placed first, and may stop an idle personal worker                                             | **implemented** (ADR-0051; #1139: #1155, #1157, #1159–#1164)                          | [`2026-12-04-self-serve-templates-without-an-operator-design.md`](2026-12-04-self-serve-templates-without-an-operator-design.md)                                                                                   |
| **Effective settings**             | **An admin's read of the settings a deployment runs with** — `GET /v1/admin/settings` (`mocactl sbx admin settings`): the control plane's own settings, the template policy and what each template host reports, each with its source and who changes it how; a token, key or CA only as set/unset (an allowlist of public settings); read-only, writes and a per-user read are follow-ups                                                                                                 | **implemented** (control plane and mocactl)                                           | [`2026-12-08-effective-settings-read-design.md`](2026-12-08-effective-settings-read-design.md)                                                                                                                     |
| **mocactl for templates**          | **The client's whole template path in mocactl** — reads (quota, policy, hosts), create with a local dry-run and follow, activate with a sized wait and release with `stopNow`, seed, egress, retire with wait, refusals with their rule, admin writes that print old → new, and a per-call record with no secret                                                                                                                                                                           | **proposed**; implementation proposed with the server units (#737 and those after it) | #737; [user guide §8](../sandbox/how-to/templates.md)                                                                                                                                                              |
| **Combined control plane**         | **One control plane for sessions and sandboxes** — a third route profile, `combined`, the union of `harness` and `sandbox`: one template store, quota and lease for Moca Pi sessions and stock-agent sandboxes; login open, enrollment on the sandbox and template-write routes; the token separation kept; sessions resolved through the store, first use and turns by build                                                                                                              | **design — accepted (C1-C4); increments 1-6 built**                                   | [`2026-11-05-combined-control-plane-design.md`](2026-11-05-combined-control-plane-design.md)                                                                                                                       |
| **Lease hints**                    | **Clients report a session's turns so the worker can end an idle lease sooner** — a `LeaseHint` call beside `LeaseKeepalive`; sessions on keepalives and Execs; the lease ends once every session on the sandbox is done; timing from one worker default, with layers later; never later than today                                                                                                                                                                                        | **accepted (2026-12-16)**                                                             | [`2026-12-15-sbx-lease-hints-design.md`](2026-12-15-sbx-lease-hints-design.md); [ADR-0052](../adrs/0052-sbx-lease-hints.md)                                                                                        |
| **Scoped egress credentials**      | **Limit an egress credential to some of the owner's sandboxes** — an optional scope of label selectors (by default the worktree's `project` label, so grants survive `sbx up` replacing the sandbox); scoped beats unscoped per destination; one credential per destination per level; fail closed across versions; `mocactl sbx credentials grant/revoke/scope`; no `moca-egress` change                                                                                                  | **implemented**                                                                       | [`2026-12-21-sbx-scoped-egress-credentials-design.md`](2026-12-21-sbx-scoped-egress-credentials-design.md); [ADR-0053](../adrs/0053-sbx-egress-credential-scopes.md)                                               |

---

## Other specs (not in a track above)

These specs predate their registration. The status shown is copied from each spec's own header on 2026-10-12; the registry does not track it separately, and several `Proposed` entries describe work that has since shipped, so verify before relying on it.

| Title                                                         | Spec                                                                                                           | Status (per spec header; "not stated" = no Status line) |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Multi-protocol model provider (Anthropic + OpenAI-compatible) | [`2026-08-20-multi-protocol-model-provider-design.md`](2026-08-20-multi-protocol-model-provider-design.md)     | Accepted                                                |
| Async prompt dispatch (`kind:"prompt"`)                       | [`2026-08-25-async-prompt-dispatch-design.md`](2026-08-25-async-prompt-dispatch-design.md)                     | Proposed                                                |
| ST4 — Go reference worker                                     | [`2026-08-26-st4-go-reference-worker-design.md`](2026-08-26-st4-go-reference-worker-design.md)                 | not stated                                              |
| Streaming `/turn` responses (SSE)                             | [`2026-08-26-turn-sse-streaming-design.md`](2026-08-26-turn-sse-streaming-design.md)                           | Proposed                                                |
| ST6 — Seam-wide output cap + explicit truncation contract     | [`2026-08-30-seam-output-cap-truncation-design.md`](2026-08-30-seam-output-cap-truncation-design.md)           | Proposed                                                |
| Claude Code workflow promotion                                | [`2026-09-02-claude-code-workflow-promotion-design.md`](2026-09-02-claude-code-workflow-promotion-design.md)   | Implemented                                             |
| E11 density: repairing the instrument (#291)                  | [`2026-09-17-e11-driver-artifact-design.md`](2026-09-17-e11-driver-artifact-design.md)                         | approved for implementation                             |
| E11 density: persistent-connection Go Exec client (#294)      | [`2026-09-18-e11-go-exec-client-design.md`](2026-09-18-e11-go-exec-client-design.md)                           | not stated                                              |
| `mocactl` — terminal client for the MU1 control plane         | [`2026-09-25-mocactl-control-plane-client-design.md`](2026-09-25-mocactl-control-plane-client-design.md)       | Proposed                                                |
| `mocactl promote` — config-bundle promotion (ADR-0038)        | [`2026-10-06-mocactl-config-bundle-promotion-design.md`](2026-10-06-mocactl-config-bundle-promotion-design.md) | Proposed (amended 2026-10-06)                           |
| Re-attach to a running turn (ADR-0040)                        | [`2026-10-09-turn-reattach-design.md`](2026-10-09-turn-reattach-design.md)                                     | Proposed                                                |
| `mocactl` subagent commands — spawn, subagents, get (#381)    | [`2026-10-12-mocactl-subagent-commands-design.md`](2026-10-12-mocactl-subagent-commands-design.md)             | Proposed                                                |
| Per-subject claim names for `/workloads` (#358)               | [`2026-10-15-per-subject-claim-names-design.md`](2026-10-15-per-subject-claim-names-design.md)                 | Proposed                                                |
| Per-workload sandboxes, `/workloads` phase 2 (#476, ADR-0043) | [`2026-10-16-workload-sandboxes-design.md`](2026-10-16-workload-sandboxes-design.md)                           | Proposed                                                |
| Audit log mirror to component stdout (#359, ADR-0044)         | [`2026-10-20-audit-log-mirror-design.md`](2026-10-20-audit-log-mirror-design.md)                               | Proposed                                                |

## Lineage & supersessions (explicit)

- The parent research doc's **M7–M12** table is **superseded by this registry.** Its M-numbers are
  retained only as the "Alias" column.
- The parent's **MCP gateway (M10)** is **superseded** by **Z4** (MCP code-mode in the sandbox): MCP
  is code the model runs in the sandbox, not a harness-forwarded gateway call.
- The parent's **sandbox credential injection (M9)** is **subsumed** by **Z5** (generalized
  credentialed egress), of which MCP-over-HTTP is one interception case.
- The parent's **inference broker (M8)** is realized concretely as **Z3** (inference injector),
  and its sidecar placement is refined to a **separate pod** (Z2 H6 — NetworkPolicy granularity).
- The June-26 re-examination **reframed Z1's harness portion**: the harness gets a SPIFFE identity
  but **no egress waypoint** (its egress is fixed-destination; see Z2 §2.4).
- **RC1** (own `RC` track) reframes the plane around **AuthBridge (Rosso Cortex)** as the mechanism, plus the `#89`
  SandboxTransport seam. It **supersedes the _mechanism_ of Z3** (the plain Go injector becomes an
  AuthBridge shared gateway once control plugins share the hop) and **implements a static single-tenant
  slice of Z5** (per-user / RFC 8693 token-exchange deferred), unifying both under one "egress
  control-plane, two deployment profiles" pattern. Z3/Z5 are retained as the deployment-profile detail
  and the home of the deferred per-user work. Topology decision: [ADR-0025](../adrs/0025-authbridge-deployment-topology.md).
- **P6.4** (P6 async fan-out) **supersedes in substance** the MVP track's
  [async leaf completion](2026-06-27-async-leaf-completion-design.md) (Archetype A, 2026-06-27).
  The split is worth stating because the two halves were superseded separately and for different
  reasons: the **substrate** (KEDA `ScaledJob`) was deprecated by
  [ADR-0041](../adrs/0041-deprecate-knative-keda-deployment.md) and removed by #691, while the
  **capability** is replaced by P6.4 — same Redis Streams queue, consumer moved into the turn
  worker ([ADR-0047](../adrs/0047-p6-async-fan-out-in-worker-drain.md) supersedes
  [ADR-0015](../adrs/0015-async-leaf-completion.md)). Archetype C's
  [scheduled dispatch](2026-06-28-scheduled-leaf-dispatch-design.md) has **no successor yet**
  (#536) and should build on P6.4's consumer rather than a second one.

---

## Documentation lifecycle

Three artifact types, three lifecycles. Code is the source of truth for _how_; the durable
value of docs is the _why_ — decisions and the alternatives we rejected.

| Artifact              | Answers                                                | Retention                                                      | Home                                    |
| --------------------- | ------------------------------------------------------ | -------------------------------------------------------------- | --------------------------------------- |
| **Spec** (design doc) | _what & why_ — alternatives, trade-offs, deferred work | committed, point-in-time; mark `Superseded by …`, don't delete | `docs/specs/` (here)                    |
| **ADR**               | one significant decision + context + consequences      | committed, **permanent & immutable**, supersession-aware       | [`docs/adrs/`](../adrs/)                |
| **Plan** (impl steps) | _how, in what order_                                   | **local-only, ephemeral** — delete once coded; never committed | [`docs/plans/`](../plans/) (gitignored) |

- A **spec** is a dated deep-dive. It's never retro-edited — a superseded spec gets a
  `Status:` header pointing at its successor and stays in git as the point-in-time record.
- An **ADR** is the permanent spine: a short, immutable record of a single decision that links
  out to the spec for the full reasoning. See [`docs/adrs/README.md`](../adrs/README.md).
- A **plan** is a throwaway checklist, obsolete the moment the code merges — so plans are
  local-only work artifacts (gitignored). See [`docs/plans/README.md`](../plans/README.md).

### Status vocabulary (specs & ADRs)

Every spec and ADR carries a `Status:` line in its header, drawn from:

> `Proposed` → `Accepted` → `Implemented` → `Superseded by <link>` (or `Deprecated`)

When a design is replaced, set the old spec's status to `Superseded by <link to successor>`
rather than deleting it — the record of what we once thought, and why we changed, has value.
(For example, the removed Redis-transport remote-exec design is marked superseded by the
gRPC/Connect sandbox-transport spec, which records the supersession in its own §12.)

## Conventions going forward

- **New Phase-2 specs** take the next free **`Zx`** id and record it in this table.
- **Filenames stay dated + descriptive** (`YYYY-MM-DD-<topic>-design.md`); the canonical `Zx` id
  lives here, not in the filename, to avoid rename churn.
- Each spec keeps the existing header block (Version / Status / Scope / Builds-on); cross-reference
  by **canonical id** (e.g. "Z3") with the filename in parentheses on first mention.
- Implementation plans live in [`docs/plans/`](../plans/) (local-only, gitignored), named for the
  spec they implement, and are deleted once the work is coded and merged.

---

_Assisted-By: Claude (Anthropic AI) <noreply@anthropic.com>_
