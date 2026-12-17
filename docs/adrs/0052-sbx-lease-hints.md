# ADR-0052: Clients report a session's turns as facts; the worker decides when a lease ends, never later than today's rules allow

- **Status:** Accepted <!-- Proposed → Accepted → Superseded by ADR-NNNN / Deprecated -->
- **Date:** 2026-12-15
- **Deciders:** MOCA team
- **Spec:** [`../specs/2026-12-15-sbx-lease-hints-design.md`](../specs/2026-12-15-sbx-lease-hints-design.md)
- **Refines:** [ADR-0048](0048-sbx-lease-mode.md) decision 3 (an idle lease ends at its idle timeout or on keepalive loss) and [ADR-0042](0042-sbx0-sandbox-service-on-sandbox-v1.md)'s per-sandbox token (every sandbox token is scoped `exec`).

## Context

A lease keeps a guest warm between Execs until its idle timeout (300 s by default) or keepalive loss. Much of that idle time follows the agent's turn, while the user reads and types, but the worker sees only tool calls; only the agent's hooks, or a proxy on its model traffic, see the turn end.

A hook can already run a timer and call `mocactl sbx reset`, but the timer dies when the laptop sleeps, each reset can extend the sandbox's lifetime, and it ends the lease for every window.

## Decision

We will have clients report facts about a session's turns with a new `LeaseHint` call, and have the worker end the lease once every session on the sandbox has passed its deadline, never later than today's rules allow.

Decisions taken in the design, each argued in the spec:

1. **Facts, not commands.** A hint says what happened in one session (`turn-start`, `turn-end`, `waiting-on-user`, `session-end`), never "end the lease", so the policy can change in the worker alone. _(spec §1, §3.1)_
2. **Never later than today, for these kinds.** Each session's deadline is capped by today's idle and keepalive-loss ends; today's other ends apply unchanged. No hint, lost or forged, holds a lease longer; a later kind that would needs its own bound. _(§3.1, §7)_
3. **A lease follows its sessions.** Keepalives and Execs carry a session id; one window's hint never cuts another window's session short. _(§3.1, §4.3)_
4. **A new RPC, not a `LeaseControl` operation:** a hint needs no answer, and a lease-changing operation can wait up to the grace limit. _(§4.2)_
5. **The relay forwards hints and keepalives as raw bytes,** so new fields need no relay change; the worker takes the workspace only from the frame the relay sets from the token. _(§3.3)_
6. **Hint-only tokens:** a token scoped `lease-hint` is accepted only by `LeaseHint`; every other route still requires `exec`. _(§2, §7)_
7. **`session-end` means the session is leaving,** not that the lease should end: it ends at its keepalive-loss end, as today, so headless calls stay as warm as now. _(§4.6)_

Timing values, the senders and the rollout are in the spec (§3.2, §3.3, §5).

### Alternatives considered

- **Client-side timers calling `sbx reset`:** see Context.
- **The control plane decides:** it has no path to workers, which dial out to the relay.
- **Sessions from hints only:** a second window that sends no hints could have its lease ended under it.
- **Ending the lease on `session-end`:** every headless `claude -p` call would start cold.
- The spec argues the first in §1 and compares the others in §4.

## Consequences

- **Positive:** an idle lease can end soon after a turn, with no client holding the policy. New kinds and fields are additive.
- **Negative / accepted cost:** a lost `turn-start` or `session-end` can end a lease early, and an interactive quit soon after a turn saves nothing.
- **Follow-up owed:** the rollout in spec §5, with shadow mode before hints act.

---

_Assisted-By: Claude (Anthropic AI) <noreply@anthropic.com>_
