# `sbx` lease hints: report a session's turns so the worker can end an idle lease sooner — Design

Version: 0.9 — December 30, 2026
Status: Accepted (2026-12-16).
Decision record: [ADR-0052](../adrs/0052-sbx-lease-hints.md).
v0.2 aligns the direct path with the agreed design: it names an MCP server's session and carries every hint until the MCP server's socket ships (§2, §3.3, §4.1, §9).
v0.3 records the relay's limits from the first implementation (§3.3).
v0.4 records what shadow mode logs and counts: facts only, scored afterwards (§3.3, §5, §8).
v0.5 records the hint-only token as built: its mint, a relay that predates it, and why it is a scope (§2, §3.1, §5, §7).
v0.6 records the senders as built: `seq` in microseconds, the opt-in startup beat, the session record, and the MCP server as `session-end`'s only sender (§2, §3.3, §5).
v0.7 records the Claude Code adapter as built: detached sending, the window picked by its nearest agent, its install, and the shadow gate metric (§3.3, §4.6, §5, §8, §9, §10).
v0.8 records the worker acting as built: `SH_LEASE_HINTS=on`, the `SH_LEASE_TIMING` default, the states that hold a lease to today's ends, and `LeaseStatus.sessions` (§2, §3.1, §3.2, §5, §8).
v0.9 records `sbx hint --agent-pid` as built and public: Cortex's `agent-turns` names its window's session by the agent's process, taken from the OS, not by text in the conversation (§2, §3.3, §5, §7, §8, §9, §10).
Builds on:

- [Lease mode](2026-11-08-sbx-lease-mode-design.md) (ADR-0048): the lease, its idle timeout and its ends.
- [Idle lifetime](2026-11-16-sbx-idle-lifetime-design.md): the MCP server's lease keepalive and `activity: false` mints.
- The lease end line's `idle`, `idle_timeout` and `charge_mib` fields, and the `lease-ended` cold cause.

## Decision summary

- Clients report facts about a session's turns with a new `LeaseHint` call; the worker decides when to end the lease, never later than today's rules allow.
- Sessions are known from keepalives and Execs; the lease ends once every session on the sandbox has passed its deadline.
- Hints name the session's MCP server and travel through its socket, or the direct path (a hint-only token) until the socket ships; the direct path ships first (§9).
- Timing starts as one worker default, in a lookup that later per-kind, per-template, per-sandbox and per-agent values can join as settings.
- The relay forwards hints and keepalives as raw bytes, so later fields need no relay change.

Each call is listed in §9.

## 1. Problem

A lease keeps one guest warm between Execs and ends after its idle timeout (300 s by default). Much of that idle time follows the end of the agent's turn, while the user reads and types, and the worker cannot tell it from the model thinking mid-turn: moca sees only tool calls. The turn end is visible only to the agent (its hooks) or its model traffic (a proxy such as Cortex).

A client can act on it today: Claude Code hooks run a timer on the laptop (`Stop` starts it, `UserPromptSubmit` cancels it) and call `mocactl sbx reset` when it fires. But the timer dies when the laptop sleeps, the policy lives on each client, each reset is an activity mint, which can extend the sandbox's lifetime, and a reset is a command ("end now") that ends the lease for every window on the sandbox. (A _window_ here is one agent session the user runs, such as one Claude Code terminal. Two windows open in the same repository share its sandbox, and each runs its own MCP server, so moca sees two sessions on one lease.)

This design moves that decision into moca: clients only report facts about a session (a turn ended, the user is back), and the worker decides when to end the sandbox's lease, once every session on it is done. No hint of these kinds, lost or forged, keeps a lease warm longer than today; a lost or late one can end a lease early and cost a cold start.

## 2. Recommended API

```proto
service SandboxExec {
  rpc LeaseKeepalive(LeaseKeepaliveRequest) returns (LeaseKeepaliveResponse);  // today; gains fields
  rpc LeaseHint(LeaseHintRequest) returns (LeaseHintResponse);                 // new; success unless the request is invalid
}

message LeaseKeepaliveRequest {  // every 30 s; today only after the MCP server's first call
  string sandbox_id      = 1;
  string session_id      = 2;    // new: the MCP server's session; keepalive loss removes it
  string agent           = 3;    // new: "claude-code", "codex", … from MCP clientInfo
  string session_kind    = 4;    // new: "attended", "unattended", …; empty: not set
}

message Exec {                   // today; read by the worker
  // … fields 1–13 as today
  string session_id = 14;        // new: which session ran it
}

message LeaseHintRequest {
  string   sandbox_id         = 1;
  string   session_id         = 2;
  HintKind kind               = 3;
  uint64   seq                = 4;    // per session; one at or below the last is ignored; 0 is unordered until the first nonzero
  string   agent              = 5;    // the session's agent, as its keepalives carry it
  int64    at_unix_ms         = 6;    // the sender's clock, for logs only
  uint32   background_tasks   = 7;    // > 0: no after-turn end
  bool     ends_with_question = 8;    // logged; no rule uses it yet
  string   session_kind       = 9;    // only if the session sends no keepalives
  string   conversation_id    = 10;   // the agent's own conversation, for logs only
}
message LeaseHintResponse {}

enum HintKind {
  HINT_KIND_UNSPECIFIED     = 0;
  HINT_KIND_TURN_END        = 1;  // → after turn
  HINT_KIND_TURN_START      = 2;  // → in turn
  HINT_KIND_WAITING_ON_USER = 3;  // → waiting on user
  HINT_KIND_SESSION_END     = 4;  // → leaving: this session only, not the lease (§4.6)
}

// relay → worker, on the attach stream
message ServerFrame { oneof msg { /* 1–5 as today */ LeaseHintFrame hint = 6; } }
message LeaseHintFrame {
  string workspace_key = 1;
  bytes  hint          = 2;   // the encoded LeaseHintRequest, forwarded unchanged
}
message LeaseKeepaliveFrame {
  string workspace_key = 1;   // today
  bytes  keepalive     = 2;   // new: the encoded LeaseKeepaliveRequest, forwarded unchanged
}

// worker → client, for sbx get
message LeaseStatus { /* 1–9 as today */ repeated LeaseSession sessions = 10; }
message LeaseSession {
  string              session_id   = 1;
  string              state        = 2;   // "unknown", "in_turn", "after_turn", "waiting", "leaving"
  uint32              in_turn_s    = 3;
  uint32              after_turn_s = 4;   // 0: off
  uint32              waiting_s    = 5;
  map<string, string> source       = 6;   // "after_turn" → "default", …
}
```

Control plane: the token mint (`POST /v1/sandboxes/{id}/token`) takes a `scope` option, `["exec"]` (the default) or `["lease-hint"]`, and its reply names the scope it minted. A `lease-hint` mint is never activity and lives at most 300 s; a sender also sends `activity: false`, for an older control plane. The shared verifier accepts `exec`, or `lease-hint` for a caller that names it; the relay does, and every route but `LeaseHint` still requires `exec` (§7). Older components: §5.

```sh
# worker settings; a value not set here comes from the next setting down (format illustrative)
SH_LEASE_HINTS=shadow                    # off (default), shadow or on; shadow and on advertise sbx:lease-hints-v1
SH_LEASE_TIMING='after_turn:<s>'         # the default, unset until shadow mode sets it (§5); the only timing setting,
                                         # beside SH_LEASE_IDLE_DEFAULT_S. after_turn:<s> or off, then optional
                                         # in_turn:<s> and waiting:<s>, comma-separated, each 1-86400
SH_LEASE_TIMING_BY_KIND='unattended=after_turn:off;attended=after_turn:<s>,waiting:<s>'  # later; ; separates kinds
SH_LEASE_TIMING_BY_AGENT='codex=after_turn:<s>'                              # later, only if data separates agents

# senders (mocactl)
mocactl sbx hint turn-end                          # via the session's MCP server
mocactl sbx hint turn-end --session S              # names the session, if S is a live MCP server's record
mocactl sbx hint turn-end --agent-pid P            # names the live MCP server whose current parent is P
mocactl sbx hook Stop --agent claude-code          # an agent's adapter, hook JSON on stdin; sbx up installs it
mocactl sbx up --session-kind unattended           # later: the session's kind, in the MCP server's config
```

## 3. Proposal

### 3.1 Session states

Each hint moves one session to a state, and the lease follows its sessions.

| State           | Entered by                                                                | Idle value                                                                                       |
| --------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| unknown         | its first keepalive on the lease, or an Exec, before it has sent any hint | none of its own: it holds the lease to today's ends                                              |
| in turn         | `turn-start`, or an Exec once it has sent a hint                          | `in_turn`; unset: none of its own                                                                |
| after turn      | `turn-end`                                                                | `after_turn`; `off`: in turn's; unset: none of its own                                           |
| waiting on user | `waiting-on-user`                                                         | the earlier of its current deadline and now plus `waiting`; unset: none of its own, so no change |
| leaving         | `session-end`                                                             | none of its own: it holds the lease until it is gone (§4.6)                                      |
| gone            | keepalive loss                                                            | none: silent for the keepalive-loss window, it holds nothing; its record stays for `seq`         |

**A session's deadline** is the time it entered its state (the hint's arrival, an Exec's end, or its first keepalive on the lease) plus that state's idle value. A session with none holds the lease to today's ends: the lease's last Exec end plus its idle timeout (the owner's `idle_timeout_s`, kept between 30 s (`LeaseIdleMin`) and `LeaseIdleCeiling`, or `SH_LEASE_IDLE_DEFAULT_S`, 300 s), and, once the lease has keepalives, `keepalive_lost` at `LeaseKeepaliveLoss` (120 s) after its last keepalive.

The lease ends `turn_end_hint` when at least one session is on it and every one is past its deadline; with none left, today's ends apply. `turn_end_hint` covers every hint deadline, whatever state set it. Today's other ends (the grace limit, reset, mode change, release, memory reclaim) apply unchanged, so no lease ends later than today's rules allow, and with `SH_LEASE_TIMING` unset none ends sooner.

Rules:

- **Exec in flight:** while an Exec runs, its session's deadline does not pass (as today, no idle or keepalive-loss end comes during an Exec; the grace limit still cuts one); other sessions' run on. The next Exec moves a session that has sent a hint back to in turn; at an Exec's end, one a hint moved after its turn or waiting and already past its deadline takes that state's value from then. A lease with an Exec no record took (an invalid session id, or the records full) never ends on hints.
- **No deadline moves later on a state change,** except back to in turn, to leaving, or back from gone. Waiting only ever shortens a deadline: a permission prompt mid-turn keeps today's idle timeout unless `waiting` is set (§4.4).
- **Repeated hints:** a hint for the state a session is already in (two senders, a retry) does not move its deadline.
- **Unknown sessions:** an authenticated hint opens the session; with no lease, it updates only the record. Session records, with the last `seq`, are kept per workspace key, with or without a lease, so `seq` survives a lease end: at most 64 per workspace key (the oldest dropped, never one on the live lease), removed with the workspace key. A session past its deadline holds nothing; its record stays only for `seq`. A kept record carries only its `seq`, labels and whether it has hinted into a later lease: the session joins that lease at its next keepalive, Exec or hint, in the state that enters, with its deadline computed then. A session that has hinted enters in turn at an Exec, since its `turn-start` can come before the lease. A sender that cannot name one session sends nothing; no hint applies to every session.
- **An Exec or keepalive with no `session_id`** (an older client) counts for one anonymous session, which sends no hints: it stays unknown and holds the lease to today's ends, and the lease-wide keepalive end applies as today. Clients without an MCP server (`mocactl sbx run`, the static `sbx` client, `sandbox/v1` callers) keep today's behavior.
- **Running work:** while a tracked process runs or `background_tasks > 0`, a session after its turn or waiting has no deadline; the idle timeout still applies, and today it ends a lease with tracked processes running. Other processes an Exec starts do not outlive it. `background_tasks` counts the agent's own background work, such as a background subagent; unset reads as 0.
- **Maximum duration:** a hint deadline on an expiring lease ends it as `max_duration`, as its next idle would.
- **Lost or unsupported:** a lost or late hint never keeps a lease longer than today; a lost `turn-start` or `session-end` can end one early. `LeaseHint` returns success whether or not the hint is used; only an invalid request is refused. A sender treats an error (an older relay's `UNIMPLEMENTED`, or its `UNAUTHENTICATED` for a hint-only token; `PERMISSION_DENIED`, `DEADLINE_EXCEEDED`, `UNAVAILABLE`) as a lost hint: it logs once and does not retry, and a hook exits 0. The relay drops and counts hints for a worker without `sbx:lease-hints-v1`.
- **Forward compatible:** a worker ignores a `HintKind` or field it does not know, and the relay forwards requests as raw bytes (§3.3), so later kinds and fields need no relay change. A hint with no lease starts none; a later kind that would start or hold a lease needs its own bound.

### 3.2 Timing: one default now, layers when the data asks for them

A session's **timing record** is `{in_turn, after_turn, waiting}`, in seconds (`after_turn` may be `off`); it may grow fields later, which an older worker ignores. The worker builds it for each session; each of its three values comes from the first of these that sets it:

1. the sandbox's own record: the owner's choice for this sandbox (later);
2. the session's kind: the client's choice for this session (later: `sbx up --session-kind KIND`, sent with every keepalive);
3. the template's: its author's recommendation for every sandbox made from it (later);
4. the session's agent: inferred from the client, not chosen (later, only if data shows agents differ);
5. the worker default (first release).

The owner's choice comes first, then the client's, then the template author's, then what is inferred: a CI session on a template tuned for interactive use gets the CI timing. An owner's sandbox value applies to every session on it, so an owner who shares a sandbox between attended and CI sessions leaves it unset.

Each value is at least `LeaseIdleMin` (30 s today) and at most the lease's idle timeout; `after_turn` may also be `off`, and the worker default must set it. The session's kind and agent (2 and 4) are worker settings, since the wire carries `session_kind` and `agent` from the first release. The sandbox's and the template's (1 and 3) need a token claim the relay copies into `Exec`, as it copies `cache_drop_s` today: one timing message, copied whole, so later values need no relay change. That is also how values set centrally would replace per-worker settings.

- **Per-agent values are used** only if measurements show agents' best after-turn values differ, and shadow mode shows the same split per agent on moca's traffic. The after-turn gap is the user's (reading, typing), so it may depend more on the person and task than on the agent; a spread across users is better met by a default that adapts to the session's own gaps, which needs an identity that survives a resume or restart (the agent's `conversation_id`, or the owner), not only the MCP server's session. Until then `agent` is still sent, so shadow mode and the end line can split by it.
- **The agent** is a short name (`claude-code`, `codex`, `opencode`, `pi`, `bob`), mapped from MCP's `initialize` `clientInfo.name` (what each agent sends is to be checked). An unknown agent takes the default.
- **A session kind** says whether a person replies between turns: `attended` (waits from seconds to many minutes) or `unattended` (CI, evals, scripts). One sandbox can serve both, so neither the sandbox nor the template says it. A worker ignores a kind it does not know. An `unattended` run cannot end its lease sooner than the 30 s floor; one that is done ends it at once with `sbx reset` or by releasing the sandbox.
- **Reporting:** `sbx get` shows each session's state, values and their sources from `LeaseStatus.sessions` (§2): `default` (`SH_LEASE_TIMING`), or `lease_idle` for an unset value, reported as the lease's idle timeout. The `lease end` line logs the timing, unset values as `unset`, and each session's state and its age. Both in `on` mode only.

### 3.3 Senders

**Hooks.** `sbx hint` is the primitive; `sbx hook <event> --agent <agent>` maps an agent's hook events to hints through a table per agent (Claude Code's first); `sbx up` installs it and `sbx rm` removes it. The Claude Code mapping, per Claude Code's [hooks reference](https://code.claude.com/docs/en/hooks) as of December 2026:

| Event                                                              | Hint                                                                                                              |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `Stop`                                                             | `turn-end`                                                                                                        |
| `UserPromptSubmit`                                                 | `turn-start`                                                                                                      |
| `Interrupt` (v2.1.335+: `Esc`, `Ctrl+C` or a denial ends the turn) | `turn-end`                                                                                                        |
| `Notification` with `permission_prompt`                            | `waiting-on-user` (it fires about 6 s into the prompt, later while the user types)                                |
| `Notification` with `elicitation_dialog`                           | `waiting-on-user`: an MCP server asks the user                                                                    |
| `Notification` with `idle_prompt`                                  | none: it fires about 60 s after Claude finishes, when the user has already been idle                              |
| `StopFailure` (v2.1.78+: the turn ends on an API error)            | `turn-end`                                                                                                        |
| `SessionEnd`                                                       | none: the MCP server sends `session-end` (§4.6); `SessionEnd` also fires on `/clear`, with the session still live |
| `SubagentStop`, `PreCompact`, `SessionStart`                       | none, and not installed (`SubagentStop`'s absence is the subagent filter **Sessions** requires)                   |

The hook (`sbx hook EVENT --agent claude-code`, installed by `sbx up --lease-hints` for the events the installed Claude Code has) reads the event's JSON from stdin, stamps `seq` and `at_unix_ms`, finds its agent, starts `sbx hint` detached with those and the agent's pid, holding none of its stdio, and exits 0 with no output. It sends the hook's `session_id` as `conversation_id`, so `/clear` starts a new conversation in the same MCP session.

```mermaid
flowchart LR
  subgraph laptop["User's machine"]
    cortex["Cortex<br/>agent-turns script"]
    hook["Agent hook<br/>mocactl sbx hint"]
    mcp["MCP server<br/>mocactl sbx mcp"]
    cortex -- "sbx hint" --> mcp
    hook -- "local socket" --> mcp
  end
  relay["Relay"]
  cp["Control plane"]
  worker["Worker<br/>decides when the lease ends"]
  mcp -- "LeaseHint, keepalives, Exec" --> relay
  hook -. "direct path: LeaseHint" .-> relay
  hook -. "direct path: hint-only token" .-> cp
  relay -- "LeaseHintFrame, unchanged" --> worker
```

**Path.** The first release sends every hint over the **direct path**: `sbx hint` mints a hint-only token (`scope: ["lease-hint"]`, with `activity: false`, unlike `sbx reset`) and sends the hint to the relay itself. It names the MCP server's session from its record in `.sbx/run/`, and only when exactly one live server has a record for the repository: the record holds the server's PID and start time, and a server is live while both match a running process (later, while its socket answers). With two or none it sends nothing, and with two `sbx get` and `sbx doctor` say so. A hook's hint goes only to the live record whose `ppid` is the hook's agent, even when it is the only live record; with no such record, or several, it sends nothing. The agent is the nearest ancestor that is not a shell (`sh`, `bash`, `zsh`, `dash`, `fish`), walking up from the hook's parent (`/proc/<pid>/stat` on Linux, one `ps` elsewhere; at most 16 levels, pid 1 included); with none found the hook passes 0, and nothing is sent. Headless `claude -p` closes its MCP server right after `Stop`, so a late `Stop` hint must not reach another window's; and a `claude -p` that window A's Bash tool runs in the same repository is its own agent, so its hints never reach A's. `--session S` names the session directly, for a sender that knows it, and only if S is a live server's record; otherwise it too sends nothing. `--agent-pid P` names the live record whose `sbx mcp`'s current parent is P, as a hook does, for a sender outside the agent that knows its process (Cortex); with no such record, or several, it sends nothing; `--session` with `--agent-pid` sends nothing. The sender runs it in the agent process's working directory: that is where `sbx mcp` found its binding, so subdirectory bindings and worktrees match. Sender and agent must share a pid namespace (a containerized sender or agent sends nothing). Accepted gap: P reused between the sender's lookup and the hint, a window of milliseconds. Later, a hook passes the hint to its window's MCP server (`mocactl sbx mcp`, which holds a token and a relay connection) over an owner-only Unix socket under `.sbx/run/`, with no mint per hint; a path too long for a Unix socket goes under mocactl's state directory instead (`run/<hash of the repository root>/<session>.sock`, also owner-only). It finds the server through the agent process they share, as Claude Code's hooks do now; for other agents (Pi, OpenCode, in-process plugins) that is to verify per agent (§10). A `sandbox/v1` caller that tags its own Execs with `session_id` can send `LeaseHint` itself.

**Sessions.** The session is the MCP server: its Execs and keepalives always carry its id. Where the repository opts in (`"leaseHints": true` in `.sbx/sandbox.json`, which `sbx up --lease-hints` writes), it mints with `activity: false` and starts keepalives at startup, otherwise at its first call; keepalives bring the lease's `keepalive_lost` end (§4). A refused startup mint does not stop it serving. It publishes an owner-only record in `.sbx/run/`, `{v: 1, session_id, agent?, session_kind?, pid, ppid, start_time, sandbox_id, created_at}`, so a sender outside the agent can name it; a record is live while its process runs with the same start time, and readers ignore other versions and remove none. As it shuts down it removes its record, then, on a lease, sends `session-end`. Where one agent process hosts several conversations, adapters set `conversation_id` and filter out subagents.

**`seq`.** Each sender stamps its own increasing value. mocactl stamps it, and `at_unix_ms` beside it, in `sbx hint` when it starts (for a hook, the hook stamps both and the detached `sbx hint` carries them), or in the MCP server for a hint it originates, from the host's monotonic clock in microseconds (exact in the relay's JavaScript decoding, which nanoseconds outgrow after about 104 days of uptime), so hints through either path order correctly for one session. Ordering needs a stamped `seq`: a hint with `seq` 0 is unordered, so until a session's first stamped hint, hints apply in arrival order, and a late, older one still applies. After a stamped hint, one at or below it, `seq` 0 included, is stale. Ordering hints from senders on different hosts needs a later, additive field.

**Cortex** (the `agent-turns` script in Cortex, [rossoctl/cortex#2649](https://github.com/rossoctl/cortex/pull/2649), observe-only, sending through `mocactl sbx hint`) reports main-agent requests only (no subagent, title or compaction calls):

- `turn-end` on a complete response that stops with no tool call, and on a stream the client cut off (an interrupt, which covers agents without an interrupt hook);
- `turn-start` on any later main-agent request: new user text, a tool result or a retry, so a retried or resumed turn is not left in after turn;
- the session: `sbx hint --agent-pid` with the pid of the agent process holding Cortex's connection, run in that process's working directory. Verified for Claude Code 2.1.x and OpenCode 1.19.4 (2026-12-30), whose MCP servers are that process's direct children; agents launched through a wrapper, or whose model traffic comes from another process, send nothing until checked (§10).

**Relay.**

- **Pass-through:** it checks a hint or keepalive against the token's worker and workspace, then forwards the request's raw bytes (`LeaseHintFrame`, `LeaseKeepaliveFrame.keepalive`), not a copy re-encoded by its generated code, so fields it does not know still reach the worker. The relay registers both methods with a deserializer that keeps the received buffer beside the decoded request; the checks run on the decoded copy.
- **Raw bytes:** the worker takes the workspace only from the frame's `workspace_key` (set by the relay from the token), never from the forwarded request; the relay refuses a hint or keepalive over 4 KiB, and a `session_id` over 128 bytes or containing a NUL character (on Execs too). It coalesces keepalives apart for at most 64 sessions per workspace a window, and passes at most 16 hints per workspace per second, dropping and counting the rest.
- **Coalescing per session:** today it drops a keepalive within 1 s (`LEASE_KEEPALIVE_COALESCE_MS`) of the last one for the same workspace. Two sessions started within a second of each other send keepalives every 30 s at almost the same moment, so one of them would be dropped every time; coalesce per (workspace, session).
- **Status:** `LeaseStatus` reaches `sbx get` whole, but the relay's generated code drops fields it does not know, so `sessions` needs a relay rebuilt from the new proto (no code change for this field).

**Observability:** a lease end reason `turn_end_hint` in `on` mode, beside today's `lease-ended` cold cause. In `/stats`, the worker counts hints by outcome (applied, repeat, stale, unknown kind, no workspace, full, malformed, off), the applied or repeated ones with no live lease, and session records held, evicted and lost. The relay and the worker each log a count line of their hint totals since start, at most once a minute after a hint, and at a graceful stop if a hint came since the last line: the relay's received by token scope, forwarded, and dropped by reason; the worker's by outcome. Shadow and `on` modes log one line per hint, a line when a session opens, joins a lease, comes back, changes its agent, is evicted or goes silent, each with the worker's clock and the state's age (the Exec line's `session=` is logged in every mode), at most 120 lines a minute per workspace.

## 4. Decisions and tradeoffs

### 4.1 Path: through the session's MCP server, the direct path, or the control plane

| Option                                                                        | For                                                                                                                                                                     | Against                                                                                                                                                                                            |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP server, with the direct path until its socket ships (proposed)**        | Once its socket ships, no mint per hint, no detached process racing the hook's timeout, and hints arrive in order; the session is the MCP server, so no id to correlate | Until the socket ships, a mint and a gRPC call per hint, sent in the background, so `seq` orders them; a local socket in the MCP server; finding the right one when two windows share a repository |
| **The direct path only:** each hint mints its own token and goes to the relay | No new client-side channel; works for any sender                                                                                                                        | A mint and a gRPC call per hint; sent in the background, so out of order (hence `seq`); the session id must match the MCP server's                                                                 |
| **The control plane takes hints and decides when leases end**                 | One HTTPS call; policy in one place                                                                                                                                     | No path from the control plane to workers (they dial out to the relay); the decision sits away from the lease it acts on                                                                           |

### 4.2 RPC shape: a new call, or a `LeaseControl` operation

| Option                                                         | For                                                                     | Against                                                                                                                                                                                     |
| -------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A new `LeaseHint`, shaped like `LeaseKeepalive` (proposed)** | A hint needs no answer, and this call gives none; it has its own fields | One more RPC and frame                                                                                                                                                                      |
| **A new `LeaseOp` on `LeaseControl`**                          | Reuses an RPC                                                           | The relay maps operations by name, so it still needs relay code; `LeaseControlFrame` has no session or kind fields; changing operations wait up to the grace limit, which a hint should not |

### 4.3 Which sessions use a lease

| Option                                          | For                                                                                                                                    | Against                                                                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Sessions on keepalives and Execs (proposed)** | Once keepalives start at the MCP server's startup, the worker sees every open session, and keepalive loss ends one; Execs tag what ran | Fields on `LeaseKeepaliveRequest` and `Exec` (`ExecRequest`'s own fields reach only the relay); keepalives from startup |
| **On Execs only**                               | One field                                                                                                                              | A session is unknown until it runs a command, and is never seen to leave                                                |
| **From hints only**                             | No Exec or keepalive change                                                                                                            | A second window that sends no hints can have its lease ended under it                                                   |

### 4.4 Kinds: all four, or `turn-end` and `turn-start` only

| Option                                | For                                                                                                           | Against                                                                                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`turn-end` and `turn-start` first** | Smallest change; covers the common case                                                                       | Permission prompts can never end sooner                                                                                                                                                   |
| **All four (proposed)**               | One API change; `session-end` is only "this session left"; `waiting` can be set later without a client change | More to agree on and test before the first ship; with `waiting` unset (the default), a permission prompt keeps today's idle timeout, so an abandoned prompt saves nothing until it is set |

The operator sets `waiting`. A lease ended during an open prompt ends like any other: the answer runs on a new, cold lease, `/workspace` is kept, and the tool result carries the lease-end notice.

### 4.5 Where timing is set

| Option                                                                                        | For                                                                                                                                                                   | Against                                                                                                                                  |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **A timing record per session from the layered lookup, only the default at first (proposed)** | One lookup covers every state, so a workload can tune in-turn and after-turn together; later layers are settings, not a redesign; ships no value the data cannot back | A worker setting, so every worker must agree; `agent` and `session_kind` on the wire before anything reads them for timing               |
| **Per-agent values from the start**                                                           | Claude Code and Codex can differ from day one                                                                                                                         | Values for agents without data would be guesses; differences between agents cannot yet be told apart from differences in model and users |
| **One after-turn value, no lookup**                                                           | Simplest                                                                                                                                                              | A later per-kind or per-agent value is a protocol change then                                                                            |
| **Per sandbox from the start, through the token**                                             | The owner tunes it, like `--idle-timeout`                                                                                                                             | Asks owners for numbers before measurements say what they should be; cannot tell two sessions on one sandbox apart                       |

Every worker in a pool needs the same `SH_LEASE_TIMING`: the deployment sets it for all, as it does `SH_LEASE_IDLE_CEILING_S`.

### 4.6 `session-end`: what it means, and who sends it

Headless `claude -p` fires `SessionEnd` and exits its MCP server on every call, so this decides whether headless use stays warm between calls. Its `Stop` hint is lost (the MCP server's record is gone by the time it is sent), so a headless session carries `turn-start` and `session-end` only.

**What it means:**

| Option                                                                                               | For                                                                                                                           | Against                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Leaving (proposed):** no after-turn deadline; the session ends at its keepalive-loss end, as today | Headless calls stay as warm as today: a call within `LeaseKeepaliveLoss` of the previous one's last keepalive finds the lease | An interactive quit soon after a turn saves nothing: the lease ends as today, about 2 min after the quit, not at the after-turn deadline |
| **Removed at once**                                                                                  | Frees memory soonest                                                                                                          | With one session, every headless call starts cold                                                                                        |
| **End the lease now (today's `reset`)**                                                              | Simplest                                                                                                                      | A command, not a fact; ends another window's lease too                                                                                   |

**Who sends it:**

| Option                                                                                              | For                                                                                | Against                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The MCP server as it shuts down (proposed)** (stdio closed, or SIGTERM; it sends before it exits) | It owns the session, so `session_id` and `seq` are exact; every agent, hook or not | An MCP server change; a crash sends nothing (keepalive loss covers it)                                                                                           |
| **The hook** (`SessionEnd` → `sbx hook session-end --agent claude-code`)                            | No MCP server change                                                               | Claude Code only; `SessionEnd` hooks share a 1.5 s default budget; in headless mode the MCP server is gone, so the hook has no session to name and sends nothing |
| **Both**                                                                                            | Each covers the other's gaps                                                       | Two senders (repeats are harmless)                                                                                                                               |

### 4.7 Optional facts: typed fields, or a map

| Option                                                  | For                                                          | Against                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| **Typed fields only (proposed)**                        | Clear and versioned; what the worker acts on is in the proto | A new fact needs a proto change first                                     |
| **Typed fields, plus a log-only `map<string, string>`** | A sender can report a new fact and see it in the data first  | An unversioned side channel; it must stay log-only, or it becomes the API |

## 5. Rollout

1. Behind `SH_LEASE_HINTS`: `off` by default, `shadow` or `on`; a worker in `shadow` or `on` advertises `sbx:lease-hints-v1`. `on` acts on hints (§3.1) with the `SH_LEASE_TIMING` default, set through `setup.sh` (`SBX_LEASE_HINTS`, `SBX_LEASE_TIMING`); deployments turn it on at step 4. An `on` worker logs what a `shadow` one does.
2. Shadow mode: log hints and the session states, without acting; what the worker would have done is scored from the logs afterwards (step 4). Its sender is the Claude Code adapter, opt-in with `sbx up --lease-hints`, over the direct path.
3. `sbx up` installs the adapter for everyone, opt-out with `--no-lease-hints`; workers still only log. In an interactive session, Claude Code holds back settings-file hooks until the folder (or a parent) is trusted; under `claude -p` they run without a trust step.
4. Hints act by default once shadow mode shows no would-be end later than today's and sets the default: shadow mode logs each hint and the next Exec, so any value can be scored after the fact, and the default is a value whose savings and extra cold starts (the next Exec after the hint's deadline, before today's end) are accepted, by thresholds set before it starts. Hints the relay drops reach no worker log, so the scoring reconciles the count lines:

   - **Key:** a process is (log source, `started_ms`); its last line in log order holds its totals. The worker's line starts `vmpool: `.
   - **Identity:** the relay's `forwarded` equals the workers' outcomes summed, exactly once each process has stopped or a minute has passed since the last hint. Otherwise either side can be ahead: by up to a minute at a crash, or a few hints in flight at a stop or a dropped stream.
   - **Count lines only:** the per-hint lines are capped, and `/stats` resets on restart.
   - **`received_*`** counts the hints answered OK, by token scope, not sender: a control plane without `scope` gives the direct path exec tokens. An `off` or older worker's hints are the relay's `no_capability`.
   - **Release:** count lines ship in the same release as relay `LeaseHint` and worker shadow mode; on main images between those merges, a missing line means unknown.
   - **Fields** are parsed by key: fields may be added, names do not change.

   Hints act only for the agents and setups shadow mode covered. The gate metric: an Exec in after-turn with no `turn-start` since the `turn-end`, and its gap, with a threshold set before shadow mode starts. Claude Code reports no `background_tasks`, so setups with background tasks stay excluded. Headless sessions carry `turn-start` and `session-end` only (§4.6), so the scorer leaves them out of after-turn gaps; latency is scored from `at_unix_ms` against arrival. Gating stays worker-side (per worker, or `off` in a timing layer), so a later gate needs no API change.

**Upgrade order:** the relay first. It rebuilds each Exec, overwriting the request id and the mode fields, so `Exec.session_id` needs a relay built from the new proto. Any mix of versions behaves as today:

| Older component                                 | What happens                                                                                                                                                                 |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay                                           | `LeaseHint` is `UNIMPLEMENTED` (the MCP server's `session-end` is noted only in its flight recorder); Execs and keepalives carry no session (the anonymous session)          |
| Relay with `LeaseHint`, before hint-only tokens | A `lease-hint` token is `UNAUTHENTICATED`: a lost hint, not re-minted                                                                                                        |
| Worker                                          | Hints dropped and counted; new fields ignored                                                                                                                                |
| Worker from before `on`                         | Refuses to start with `SH_LEASE_HINTS=on`: rebuild the binary first (`install-host.sh` refuses to install one with `on`)                                                     |
| mocactl                                         | No session ids or hints (the anonymous session)                                                                                                                              |
| mocactl from before public `--agent-pid`        | Releases since `sbx hook` accept `--agent-pid` (logged as the hook's); older ones refuse it as unknown and send nothing, exit 0                                              |
| Control plane                                   | An `exec` token, which `LeaseHint` accepts, with the exec token's lifetime; no `scope` in the reply; before 1.25.0 it ignores `activity: false`, so every mint counts as use |

`sbx hint`'s `--agent-pid` is public and stable; `--seq`, `--at-ms`, `--agent`, `--conversation` and `--hook-event`, which `sbx hook` passes its detached `sbx hint`, are internal.

## 6. Not in scope

Suspending or snapshotting a lease; changing the default idle timeout; session kinds and per-template and per-sandbox records (the lookup has a place for each; built later); senders that do not run on the user's machine.

## 7. Security

A hint needs a sandbox token, whose holder can already keep the lease alive. No hint holds a lease past today's rules: a forged one (say, a `turn-start`) at worst holds memory to that bound, and a lost one at worst costs a cold start. Session ids and agent names are unauthenticated labels, but every session on a sandbox belongs to its owner.

- **Direct-path tokens are hint-only** (`scope: ["lease-hint"]`): only `LeaseHint` accepts one, and every other route (`Exec`, `Abort`, `LeaseControl`, `Release`, `LeaseKeepalive`) answers `PERMISSION_DENIED`. It is a scope of the sandbox token, not a token type of its own like the set-mode token, because an `exec` token must pass `LeaseHint` too. mocactl's direct-path sender (`sbx hint`) mints one for each hint and keeps it in memory for that call, so it is never refreshed. A leaked one can only send hints for 300 s. Minting is owner-only and costs what an `activity: false` mint does; the relay's 16 hints per sandbox per second bounds its use.
- **`--agent-pid` and `--session` are for same-user senders**: either can name any live session in the repository, so a binding is only as trustworthy as its source; Cortex takes it from the OS, never from model traffic.
- **The MCP server's socket and its directory are owner-only** (0700 directory, 0600 socket, in `.sbx/run/` or the state directory), so another local user cannot send hints through them.

## 8. Testing

- **Worker, unit:** the deadline formula and each rule in §3.1 (an Exec in flight, no deadline later on a state change, repeats, unknown sessions, untagged Execs and keepalives, waiting never moving a deadline later, running work, maximum duration); session records are capped at 64 per workspace key; a hint with no lease starts none; session records and the last `seq` survive a lease end, and a kept record joins a later lease only at its next keepalive, Exec or hint; a stale `seq` is ignored; a session that sends no keepalives, on a lease that has them, ends at `keepalive_lost`; a keepalive-flagged Exec refreshes that end; the count line carries every outcome's total since start, hints `off` included, after a hint at most once per window and at close if a hint came since, outside the per-workspace line cap.
- **Relay:** a hint or keepalive with an unknown field reaches the worker unchanged; keepalives from two sessions within 1 s both arrive; `Exec`, `Abort`, `LeaseControl`, `Release` and `LeaseKeepalive` with a `lease-hint` token are refused; hints to a worker without `sbx:lease-hints-v1` are dropped and counted; the count line carries the totals since start, by token scope, after a hint at most once per window, and drain logs it first if a hint came since; a hint or keepalive over 4 KiB is refused; a forwarded request naming another sandbox does not change which workspace the worker acts on.
- **mocactl:** the Claude Code hook mapping (§3.3); a hook's hint reaches only its nearest agent's MCP server, never a lone other one, nor an outer agent's from a nested `claude -p`; the direct path mints a `lease-hint` token with `activity: false`, and gets `exec` from a control plane without the `scope` field; the MCP server's startup mint is `activity: false`, and it sends `session-end` before it exits on stdin close and on SIGTERM; the direct path names the one live MCP server's session, and sends nothing with two live records, none, a dead one (a reused PID included), or a `--session` that is not a live record, and `sbx get` says so; `--agent-pid` names only the live record whose `sbx mcp`'s current parent it is, never one reparented after its agent exited; a sender exits 0 on any error.
- **Version skew:** each row of §5's table behaves as today.
- **End to end:** headless `claude -p` calls within `LeaseKeepaliveLoss` of the previous call's last keepalive stay warm; a second window keeps its lease while the first sends `turn-end`; a lost hint never keeps a lease past today's ends.
- **Worker, `on`:** with `SH_LEASE_TIMING` unset, no lease ends sooner than with hints off; `SH_LEASE_TIMING`'s parse refuses an unknown or repeated key and a bad number; `LeaseStatus.sessions` lists the live lease's sessions in `on` mode only.
- **Live:** `SH_LEASE_HINTS=shadow` advertises the capability but never ends a lease; shadow mode (§5) logs the facts step 4 scores, before anything acts on them.

## 9. Calls made in this design

- **Path:** hints go through the session's MCP server; the direct path carries them until its socket ships (§4.1).
- **Direct path first:** it ships before the MCP server's socket, so shadow mode can start with no new channel between hooks and the MCP server. It suits opt-in shadow mode; step 3 of §5 (on for everyone) needs the socket, or at least the hint-only token and an older relay's UNIMPLEMENTED cached per sandbox. Until then §4.1's "detached process racing the hook's timeout" is what ships. It names the session from the MCP server's record only when one live server has a record for the repository (a hook: only its agent's record, §3.3), and otherwise sends nothing; the socket follows.
- **Call shape:** a new `LeaseHint` call, not a `LeaseControl` operation (§4.2).
- **Sessions:** on keepalives and Execs, with keepalives from the MCP server's startup (§4.3).
- **Upgrade order:** the relay first, not Execs forwarded raw, since the relay overwrites Exec fields (§5).
- **Shadow mode's sender:** the Claude Code adapter, opt-in until it is on by default (§5).
- **Adapters:** a table per agent behind `sbx hook --agent`, Claude Code's first; other agents and Cortex follow (§3.3).
- **Kinds:** all four from the start (§4.4).
- **Waiting:** a waiting hint only shortens a deadline, and changes nothing while `waiting` is unset (§3.1).
- **Timing:** one worker default, chosen from shadow mode's data before hints act, in a lookup with places for later layers (§4.5).
- **`session-end`:** the session is leaving: it ends at its keepalive-loss end, as today, and the MCP server sends it as it shuts down (§4.6).
- **Optional facts:** typed fields only (§4.7).
- **Two windows in one repository:** Claude Code's hooks and Cortex (with `--agent-pid`) find each window's MCP server by its agent's pid (§3.3); `sbx hint` with neither `--agent-pid` nor `--session`, and other agents' hooks, send nothing while the session is ambiguous, and `sbx get` says so. Rejected: the session id in each sandbox tool result, read back from the request; tool results reach the model's traffic, so any tool's output could forge it.
- **Direct-path tokens:** hint-only (`scope: ["lease-hint"]`), through a `scope` field on the mint; only `LeaseHint` accepts one (§2, §7).
- **Reporting:** a `LeaseStatus.sessions` field for `sbx get` (§2).
- **Claude Code adapter:** the opt-in sticks (a later plain `sbx up` keeps it; `--no-lease-hints` takes back the hooks and the binding's flag); `settings.local.json` is kept out of git by `.git/info/exclude`, never `.gitignore`, and `sbx rm` leaves that line (linked worktrees share the file); a tracked `settings.local.json` is refused; `Interrupt` and `StopFailure` are installed only on versions that have them; a hook that finds no agent sends nothing rather than fall back to the one live record (§3.3).

## 10. Open items

- How a hook finds its own window's MCP server on each agent other than Claude Code, including when two windows run in one repository. For Claude Code, the MCP server's record names the agent as its `ppid`, and the hook's nearest non-shell ancestor is that agent (§3.3).
- Which agents' MCP server is a direct child of the process holding the model connection, for Cortex's `--agent-pid` (§3.3): Claude Code 2.1.x and OpenCode 1.19.4 are verified (2026-12-30); others are to check. A possible follow-up: a wrapper-tolerant agent pid in the record.
- What each agent sends as `clientInfo.name`, for the `agent` field: Claude Code 2.1.348 sends `claude-code` and OpenCode 1.19.4 `opencode`; Codex's `codex-mcp-client`, mapped to `codex`, is not yet checked against a running Codex.
