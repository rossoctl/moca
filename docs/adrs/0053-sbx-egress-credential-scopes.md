# ADR-0053: Scope `sandbox-egress` credentials to sandbox labels; a scoped credential takes precedence over an unscoped one

- **Status:** Accepted <!-- Proposed → Accepted → Superseded by ADR-NNNN / Deprecated -->
- **Date:** 2026-12-21
- **Deciders:** MOCA team
- **Spec:** [`../specs/2026-12-21-sbx-scoped-egress-credentials-design.md`](../specs/2026-12-21-sbx-scoped-egress-credentials-design.md)
- **Refines:** [ADR-0046](0046-sbx-egress-credentials-owner-lookup.md): a credential is no longer
  selected by `(owner, destination)` alone, and one owner may hold two credentials for one
  destination.

## Context

A user's `sandbox-egress` credentials reach every live sandbox they own (ADR-0046). Users want two
tokens for the same host with different powers: a read-only GitHub token for an agent doing
read-only work in one sandbox, a write token for an agent that pushes in another (#1411). Path
prefixes cannot split them, because the URLs are the same, and the control plane refuses two
credentials for one destination.

A moca sandbox is not a lasting identity: it has a random id, ends after 7 idle days, and `sbx up`
replaces it. Names are unique only among live sandboxes. Labels are set by the owner at creation and
never change, and `sbx up` already labels each sandbox with a `project` that stays the same for a
worktree across replacements.

The control plane's stores drop descriptor fields they do not know, so a new field read by an
older control plane after a rollback would be silently ignored.

## Decision

We will give `sandbox-egress` credentials an optional scope, a list of label selectors, and inject a
scoped credential only into sandboxes whose labels match. An unscoped credential reaches every
sandbox, as today.

1. **Labels, not ids or names.** A grant defaults to the current worktree's `project` label, so it
   carries over to every sandbox `sbx up` creates there. _(spec §2, §4.2)_
2. **Scoped beats unscoped,** per destination, after the longest-prefix rule. Adding a scoped write
   token changes nothing for sandboxes it does not match. _(§2, §3.3)_
3. **One credential per destination per level.** Two unscoped credentials, or two scoped ones with
   the same selector or a live sandbox matching both, cannot share a destination. Overlaps the
   write check cannot see fail closed at lookup: no token. _(§3.4)_
4. **Allow-lists only.** No deny entries. A grant never silently narrows an unscoped credential
   (`grant --only` does, with confirmation). Revoking the last selector leaves the credential
   dormant, never unscoped. _(§2, §4.1)_
5. **Fail closed across versions.** Scoped entries are stored so that an older control plane sees
   no destinations for them. A rotation without a scope keeps the stored scope. `mocactl` refuses
   to write a scope a control plane cannot store. The Kubernetes Secret store, which cannot
   serialize a subject's writes, refuses scopes. _(§3.1, §3.2, §4.4)_
6. **Control plane and `mocactl` only.** `moca-egress` already asks and caches per `(sandbox,
host)`; the proto, relay and worker do not change. _(§5)_

### Alternatives considered

- **Scope by sandbox id:** the grant vanishes with the sandbox.
- **Scope by sandbox name:** a later, unrelated sandbox can inherit it.
- **A first grant narrows an unscoped credential:** every other sandbox loses it without warning.
- **Deny-lists:** a second model, and a missed deny fails open.
- **Default deny for every credential:** breaks existing users; an opt-in setting is a follow-up.
- **The agent names the credential it wants:** a compromised agent would pick the write token.
- The spec compares these in §6.

## Consequences

- **Positive:** the read/write split works with one extra credential and no change to existing
  sandboxes. Grants survive sandbox replacement. Nothing on the KVM hosts changes.
- **Negative / accepted cost:** a revoke takes effect only when the proxy's cached answer expires
  (60 s by default, 300 s at most). Scoping holds only as far as the agent is held inside its
  sandbox: an agent with a local shell and the user's `mocactl` login can reach another sandbox or
  create one with matching labels. A rollback hides scoped credentials instead of serving them,
  which can break a sandbox that relied on one. A `combined` control plane on the Kubernetes Secret
  store gets no scopes. ADR-0046's phase-1 host-token risk is unchanged.
- **Follow-up owed:** scoping the MI1 harness grant (this change only leaves scoped credentials
  out of it); an opt-in default-deny setting; showing scopes in the Credentials overlay with
  #1408.

---

_Assisted-By: Claude (Anthropic AI) <noreply@anthropic.com>_
