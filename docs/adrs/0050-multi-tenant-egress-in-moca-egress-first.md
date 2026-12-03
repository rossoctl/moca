# ADR-0050: Grant-bound egress is built in `moca-egress` first; Cortex replaces it only as a conforming process

- **Status:** Proposed <!-- Proposed → Accepted → Superseded by ADR-NNNN / Deprecated -->
- **Date:** 2026-12-02
- **Deciders:** MOCA team (to confirm)
- **Issues:** [rossoctl/cortex#2042](https://github.com/rossoctl/cortex/issues/2042) (its decision D1),
  [rossoctl/moca#241](https://github.com/rossoctl/moca/issues/241) (MI1 S6)
- **Spec:** [`../specs/2026-09-28-moca-multi-user-isolation-design.md`](../specs/2026-09-28-moca-multi-user-isolation-design.md)
  (MI1) D4, §8.3, §12.3, §14 ·
  [`../specs/2026-10-26-sbx-egress-credentials-design.md`](../specs/2026-10-26-sbx-egress-credentials-design.md)
  (SBX0.2b) §8, §9
- **Reaffirms:** MI1 D4 and §14. **Refines:** [ADR-0046](0046-sbx-egress-credentials-owner-lookup.md)
  (who builds phase 2, and where).

## Context

`moca-egress` is the one egress proxy on a KVM host. It already serves **many users at once** on the
sandbox path. A guest's caller is the per-VM listener that accepted the connection (MI1 I3), and
credentials resolve by the sandbox's owner (ADR-0046 phase 1). SBX0.2b's acceptance item 3 tests a
second user on the same host. `moca-egress` refuses `MOCA_TENANCY=multi` and a non-empty
`Register.grant` (`remote-worker/internal/egress/config.go`, `proxy.go`). Both refusals cite MI1 S2:
they guard **grant semantics**, which are not built. They do not mean "one user per host", although
`config.go`'s message, "moca-egress is single-tenant only (MI1 S2)", reads that way. Phase 2 rewords
it (follow-up below).

So the open gap is not multi-user serving. It is **binding each credential lookup to the user's own
authority**. Until that is built, the per-host egress token alone releases the credentials of every
owner with a live sandbox on that host (ADR-0046's accepted risk). Phase 2 closes it: the user's
sandbox token rides `Exec`, then `Register` and `Rebind`, then the lookup. Every step of that is a
moca contract change: the `sandbox/v1` proto, the relay, `microvm-worker`, the egress control
protocol and the control plane.

MI1 D4 and §14 set the terms for Cortex. It replaces `moca-egress` only when **both** hold: it
passes the conformance suite (`remote-worker/egress/conformance`) unchanged, and MOCA needs a
capability that only Cortex has. Switching only to switch adds a hop and a larger attack surface.

cortex#2042 proposes reversing that order (its D1). Multi-tenancy would be built in Cortex, as a
general core with moca drivers behind a build tag, and Cortex would then retire `moca-egress`.
The Cortex-side work has merit for Cortex. Its `hostegress` build already runs moca's suite in
Cortex CI (cortex#2085). But for moca the plan:

- gains security only from moca's own grant path (its step 6b). Its Cortex steps bring a second
  implementation to parity, no further;
- puts that grant path, moca's most important open egress item, behind another repository's
  nine-step plan and release cycle, which MI1 §2.4 named as a reason to build `moca-egress`;
- makes Cortex a requirement of the sandbox service, where today moca does not require Cortex
  (`2026-10-27-sbx-up-cortex-design.md` §2);
- offers "multi-tenancy built once, in a general core" as §14's capability. That is parity, not a
  capability moca lacks. The real candidate, body plugins with intent (cortex#1487), comes only
  after that plan's switch, in its step 10 ("later"). D1's own row offers moving it before the
  switch as the alternative.

## Decision

We will build grant-bound egress, sandbox-credential phase 2, in **`moca-egress` first**, and keep it
as moca's host egress proxy and the **reference implementation** of the egress contract. Cortex, or
any other proxy, replaces it under MI1 §14's two conditions, unchanged, and only as a **process
replacement**.

What that means:

1. **One contract, changed once, for every implementation.** moca specifies and builds the grant
   path:
   - `Exec.grant` at field **14**. Field 7 is `mode`, and 8–13 are taken.
   - The relay forwards the verified sandbox token.
   - `Register.grant` accepted and verified. The field exists (`bytes grant = 3`) and is refused
     when non-empty today, so only its behaviour changes.
   - `Rebind{sid = 1, grant = 2}`, new, in field 3 of `ControlRequest`. That field is reserved at
     message level today, because proto3 allows no `reserved` inside a oneof, and S2 turns it into
     the oneof arm `Rebind rebind = 3`. On the sandbox path `sid` is the sandbox id (`wsk = sbx`), so
     MI1 §9.3's `Rebind{sandbox_id, grant}` is the same message.
   - The token on `POST /v1/egress/credential`.

   The conformance suite gains cases under `MOCA_TENANCY=multi`, and `grant_refused_under_single`
   is split, so every implementation is measured against the same cases.

2. **One verifier.** The Go check of the sandbox token (and later of MI1's grant) is a **public**
   package next to `egress/conformance`, not under `internal/`, so other modules can import it. It
   is tested against the control plane's golden vectors
   (`packages/control-plane/test/fixtures/grant-vectors.json`). `moca-egress` and `microvm-worker`
   use it, and any other implementation may import it rather than write a third copy.
3. **A replacement conforms. moca does not adapt to it.** It installs as `moca-egress.service`
   (`Type=notify`) with the same environment, `LoadCredential=` names, control socket, refusal
   shapes and audit events (`via: "moca-egress"`). `install-host.sh` and the host agent change
   nothing for the swap. This is a requirement on Cortex's `hostegress` build, and it replaces
   cortex#2042 D9's plan that the host agent also read Cortex's own unit. A replacement that installs
   under another name makes D9's host-agent change part of the swap, and that swap's ADR must say
   so.
4. **An implementation may not widen the contract.** Intercepted connections stay HTTP/1.1, with
   `Upgrade` removed (SBX0.2b §5.2). Under `multi`, an allow-all `MOCA_EGRESS_ALLOW=*` is refused.
   Widening either is a moca contract change, made in the spec first.
5. **Scope is the sandbox path.** MI1 S2's harness grants and `POST /internal/token` stay designed
   and unbuilt. No implementation needs them until S2 is planned.

When a swap is proposed, its ADR names the capability that meets §14's second condition. Parity does
not.

### Alternatives considered

- **Multi-tenancy in Cortex first, then retire `moca-egress`** (cortex#2042 D1). Rejected: see
  Context. moca would get parity, the grant path would wait on an external plan, and Cortex would
  become required for the sandbox service.
- **Cortex now, because its suite job is green but for a known-failures list.** Rejected: that fails
  both of §14's conditions.
- **Two implementations built side by side, with no reference.** Rejected: the suite would be the
  only specification, with no implementation that is right by definition to check the suite
  against.
- **Keep phase 2 owed and accept the host-token risk longer.** Rejected: cortex#2042's review
  confirms it is the weakest point on the host (its D10). Nothing gets better while it waits.

## Consequences

- Positive: phase 2 ships on moca's schedule and closes ADR-0046's accepted risk. Each contract
  change lands once, with the suite cases that pin it. Cortex's own work (cortex#2086–#2089: the
  connection binding, the resolver seam, its refusal and audit drivers) is unaffected, and its suite
  job is the measure of a later swap. The swap stays a process replacement.
- Negative / accepted cost: moca maintains `moca-egress` as long as it is the reference, and may later
  retire code it wrote. Two implementations of one contract coexist until then. Cortex's grant step
  (cortex#2090) waits for moca's contract changes, as it would under D1.
- Follow-up owed:
  - **Phase 2 design and build** (SBX0.2b §9), with amendment notes on MI1 §8.2, MI1 §16 (the S4
    row of its implementation notes) and SBX0.2b §9 to say field 14, not 7. Phase 2 also rewords
    `config.go`'s `multi` refusal so that it names grants, not tenancy, while they are unbuilt.
  - **Leases and token lifetime.** A lease VM lives up to 8 h, or 4 h at level 2 (ADR-0048), and its
    level-2 processes use egress between Execs. The sandbox token lives 900 s by default. The phase 2
    design must say who sends `Rebind` with a fresh token between Execs before phase 2 is required
    for leases.
  - **`vm_id` is unique per control connection, not per host.** Each worker numbers its VMs from
    `vm-1` (`vmpool/pool.go`, `nextIDLocked`). The control server keys bindings on `vm_id` alone, a
    `Register` from another connection supersedes the first, and `Unregister` is not scoped to its
    connection (`egress/control/server.go`). So two template workers on one `moca-egress` cut each
    other's VMs off egress. It fails closed: a loss of availability, never of attribution. Key
    bindings by (control connection, `vm_id`), and state that rule in the contract and the suite.
  - **A worker field in egress audit events** (cortex#2042 D6), accepted by the control plane before
    any proxy emits it.
  - A reply on cortex#2042 recording this decision as moca's answer to D1.

---

_Assisted-By: Claude (Anthropic AI) <noreply@anthropic.com>_
