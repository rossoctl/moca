---
sidebar_position: 7
---

# Keep a guest between commands (lease mode)

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

By default a sandbox runs **per-exec**: every command gets a fresh VM, and only `/workspace` carries
over. A **lease mode** keeps the guest between commands instead. The page cache stays warm, and
`/tmp`, `/var` and installs outside `/workspace` survive until the lease ends. This page shows how
to pick a mode, what ends a lease, and how to run a process that outlives its command.

| Mode              | What survives between commands                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `per-exec`        | `/workspace` only (the default)                                                                                                                    |
| `lease`           | the guest: `/tmp`, `/var`, installs outside `/workspace`. Every process still dies at the end of each command, and each command gets a fresh shell |
| `lease+processes` | as `lease`, plus **tracked processes** you start with `mocactl sbx proc start`, which outlive the command that started them                        |

**Your deployment decides which modes you may pick.** `per-exec` is always allowed, and `lease`
and `lease+processes` are allowed too unless your operator turns them off. A new sandbox still
runs `per-exec` until you pick a lease mode. Picking a mode your deployment does not allow is
refused (`mode_not_allowed`); `mocactl sbx settings` lists the modes you may pick.

## Create a sandbox in a lease mode

```bash
mocactl sbx create --mode lease
mocactl sbx create --mode lease+processes --idle-timeout 900
```

`create` prints the new sandbox's id; pass it as the `ID` of the commands below. Without an `ID`,
they use the sandbox `sbx up` bound (the nearest `.sbx/sandbox.json`). Moving to a lease mode is
an upgrade, so it is accepted only from a terminal.

**The lease ends after `--idle-timeout` seconds without a command.** Without the flag, the worker's
default applies (300 s). Your deployment caps what you may set (1800 s by default). When the
lease ends, the next command starts a new guest: `/workspace` is kept, and everything else in the
guest is gone.

**`--cache-drop` sets how long the lease waits before its guest drops its page cache.** After that
many seconds without a command, the guest lets go of the files it has read, and the next command
reads them again from the host's cache. A longer delay suits a workload that pauses often and
rereads large files; a shorter one frees memory sooner. Without the flag, the worker's applies (30 s
unless its operator changed it). You may set 30 s up to the deployment's cap (1800 s by default);
a worker with the drop turned off ignores it.
`sbx mode` keeps the current value unless you give `--cache-drop`.

## Check and change the mode

```bash
mocactl sbx get [SANDBOX]               # the build (memory, vCPUs), mode, epoch, idle timeout and cache drop (for a live lease, the values the worker applies), the lease's state and, on a worker that acts on hints, its sessions
mocactl sbx mode lease [SANDBOX]        # change the mode (keeps the idle timeout unless given)
mocactl sbx mode per-exec [SANDBOX]     # a downgrade to per-exec ends the lease
mocactl sbx reset [SANDBOX]             # end the lease now: the next command starts a new guest
```

- A worker that cannot be reached takes a mode change at its next command.
- Going from `lease+processes` to `lease` keeps the lease and stops the tracked processes;
  `mocactl sbx mode` prints the ones it stopped.
- `mocactl sbx` and its MCP server show each lease event as one line, for example
  `[sandbox] guest restarted (idle, 14:02): ...` when a lease ended because it was idle.

## When a lease ends

A lease ends in one of these ways, and `mocactl sbx` and its MCP server print a line saying why
(for example `[sandbox] guest restarted (idle, 14:02): ...`):

- **No command for the idle timeout** (300 s unless you set `--idle-timeout`). It counts from the
  end of the last command. An open agent session does not keep a lease alive on its own.
- **The agent went away.** While your agent runs, `mocactl sbx mcp` tells the sandbox every 30 s,
  from its first command (from its start, when the repository
  [opts in](#report-the-agents-turns-sbx-hint)), that it is still there. If 2 minutes pass
  without that signal (the agent exited, the laptop went to sleep, the network dropped), the
  lease ends without waiting for the idle timeout. A lease with
  no client keepalive (from `mocactl sbx run`, `put`, `pull` or `push`, or a `sandbox/v1` client
  that leaves `Exec.keepalive` false) ends by the idle timeout only. A client that sets it, and calls
  `LeaseKeepalive` every 30 s, gets the 2-minute rule too
  ([Lease mode](../reference/direct-api.md#lease-mode)).
- **It ran too long.** After 8 hours (4 hours at `lease+processes`, unless your operator changed
  it) the lease is _expiring_: commands still run, each with a warning, and the lease ends at the
  next idle moment, or 30 minutes later at the latest.
- **The host ran short of memory.** The lease idle the longest is reclaimed first; one running a
  command never is.
- **You ended it**, with `mocactl sbx reset` or a change to `per-exec`.
- **The worker restarted** (an upgrade, a host reboot).
- **The host was lost** (a crash, on a deployment with host failover): another host takes the
  sandbox over and ends the lease (`host_moved`). `/workspace` is kept as of the lease's last end,
  or the last command run since without a lease: what the lease's commands wrote since may be lost,
  even a file you ran `sync` on inside the guest. A guest's `sync` reaches only the host's cache,
  which a crash loses; only a lease's end makes its files durable. To keep a result through a host
  crash, end the lease (`mocactl sbx reset`) once it is written.
- **Every session is past its deadline**, on a worker that acts on
  [hints](#report-the-agents-turns-sbx-hint): every session on the lease has been where it is in its
  turn (in it, after it, or waiting on you) for longer than the operator allows (`turn_end_hint`). A
  session that never sent a hint holds the lease to the idle timeout; after its turn or waiting, a
  tracked process still running holds it too.

Whatever the reason, `/workspace` is kept and the next command starts a new lease; `/tmp`, `/var`,
installs outside `/workspace` and tracked processes are gone.

## Report the agent's turns (`sbx hint`)

Each `mocactl sbx mcp` is one session on the sandbox: its keepalives and commands carry its id, and
it publishes a record of itself in `.sbx/run/` (owner-only) while it runs. As it shuts down (its
agent closes it, or SIGTERM) it removes the record and, on a lease, sends `session-end`.

To start the session with the agent rather than at its first command, run
`mocactl sbx up --lease-hints` (below), set `"leaseHints": true` in `.sbx/sandbox.json`, or set
`MOCACTL_SBX_LEASE_HINTS=1`.

An agent hook reports where the session is in its turn:

```bash
mocactl sbx hint turn-end || true   # also turn-start, waiting-on-user, session-end
mocactl sbx hint turn-end --session ms_…
mocactl sbx hint turn-end --agent-pid "$AGENT_PID"
```

(`|| true` keeps a hook quiet with a mocactl that predates `sbx hint`.)

- It names the session of the one live `sbx mcp` in this repository, or `--session`'s. With none,
  or two or more, it sends nothing and says so on stderr; `mocactl sbx get` and `mocactl sbx doctor`
  show the live sessions.
- A sender outside the agent runs `sbx hint` in the agent process's working directory with
  `--agent-pid "$AGENT_PID"`: the hint goes to the session of the `sbx mcp` whose current parent is
  that process; with none or several it sends nothing. It always exits 0, with the reason on
  stderr. Pass `--session` or `--agent-pid`, not both. A mocactl from before this flag was public
  logs such a hint as the hook's; one from before `sbx hook` refuses the flag and sends nothing.
- Each hint is sent once, on a hint-only token minted for it. From control plane 1.25.0 the mint
  is not counted as use; an older one counts it.
- The whole command takes at most 5 s. A hint not sent (a usage error, no login, an older relay, no
  answer in time) is said on stderr; the command still exits 0, so a hook never fails over it.
- What a worker does with hints is its operator's setting: by default nothing; it can log them or,
  for a trial, act on them. Then the lease can end before the idle timeout
  ([When a lease ends](#when-a-lease-ends)), and `mocactl sbx get` lists each session's state and
  timing.

### Claude Code's hooks (`sbx up --lease-hints`)

```bash
mocactl sbx up --lease-hints
```

This writes `"leaseHints": true` to `.sbx/sandbox.json`, and adds Claude Code hooks to
`.claude/settings.local.json` (your personal project settings), next to any hooks you have
there. Each one runs `mocactl sbx hook EVENT --agent claude-code || true`:

| Claude Code event                                          | Hint              |
| ---------------------------------------------------------- | ----------------- |
| `UserPromptSubmit`                                         | `turn-start`      |
| `Stop`, `StopFailure` (2.1.78+), `Interrupt` (2.1.335+)    | `turn-end`        |
| `Notification` (`permission_prompt`, `elicitation_dialog`) | `waiting-on-user` |

- `up` installs only the events your `claude --version` has; run `up --lease-hints` again after
  upgrading Claude Code.
- The hook reads the event's JSON, starts `sbx hint` in the background, and returns at once. It
  prints nothing and always exits 0.
- It sends the hint with Claude Code's own session id as the conversation, so `/clear` starts a new
  one.
- The hint goes only to the `sbx mcp` its own Claude Code started; if none is live, or several,
  nothing is sent. Headless `claude -p` closes its `sbx mcp` before `Stop`, so its last
  `turn-end` is not sent.
- `mocactl sbx claude --sandbox X` sets `MOCACTL_SBX_HOOK_SANDBOX`, so its hooks name X too. With
  `--control-plane-url URL` it sets `MOCACTL_SBX_URL`, which points every mocactl the agent runs at
  that control plane.
- `mocactl sbx doctor` shows the last hook hint, its event and outcome, and warns if a hook is
  missing or the hint was lost.
- A later `mocactl sbx up` keeps both changes; `mocactl sbx up --no-lease-hints` takes them back.
- `up` refuses a `settings.local.json` that git tracks, and adds it to `.git/info/exclude` unless
  git already ignores it. That line stays.
- `mocactl sbx rm` removes only the hooks `up` added, and the binding with `.sbx/`. It and
  `--no-lease-hints` delete `settings.local.json` if `up` created it and nothing else is in it.
- Claude Code runs hooks from a settings file only once you trust the folder, and a running session
  picks up new hooks only after a restart.

## Run a process that outlives the command (`lease+processes`)

Only a tracked process survives the command that started it. Anything else a command starts in the
background (`&`, `nohup`, `setsid`) still dies when the command ends.

```bash
mocactl sbx proc start --name web -- python3 -m http.server 8000   # prints its id, name and pid
mocactl sbx proc list                                              # id, name, pid, state, age and memory
mocactl sbx proc logs web --tail 50                                # the last lines of its stdout and stderr
mocactl sbx proc stop web                                          # TERM, then a kill after 10 s
```

- `--cwd D` starts it in a directory inside `/workspace`; a name must be unique among the running
  processes.
- A process's state is `running`, `exited(code)` or `killed(signal)`. An exited process stays listed
  until the lease ends.
- On a terminal, `proc logs` removes control sequences; `--raw` keeps them, and piped output is
  always as written.
- When the lease ends, its tracked processes end with it.
- A running process does not keep the lease alive. A command must reach the sandbox within each
  idle timeout: `proc list` counts, `mocactl sbx get` does not. For a job longer than one command
  allows, see [Run a long job](work-with-a-sandbox.md#run-a-long-job).

## Known limits

- **Cancelling a command can end the lease on an older snapshot.** If your operator's snapshot was
  built before v0.12.0 and you or your agent abort a command (Ctrl-C), the lease ends with it and
  the next command starts a new guest. `/workspace` is kept. On a newer snapshot, the guest stops
  the aborted command and the lease is kept. Aborting a process command (`lease+processes`) still
  ends the lease.
- **A lease holds its guest's memory while it lives.** On a snapshot built from v0.12.0, the guest
  lets go of cached files after the lease has been idle for a while (30 s by default, or
  `--cache-drop`); on an older one it keeps them. Your operator may keep the idle timeout short, or
  the lease modes off, on a busy host.
- **At most 4 tracked processes** run at once at `lease+processes`, unless your operator changed it.

## From your own code

A direct `sandbox/v1` client sees the same modes: the mode reaches the worker in the sandbox token,
and `LeaseControl` reads, resets or changes the lease. See
[Lease mode](../reference/direct-api.md#lease-mode) and
[Tracked processes](../reference/direct-api.md#tracked-processes-leaseprocesses) in the API
reference.

All the flags: [`mocactl sbx` reference](../reference/cli-sbx.md).

**See also.** [Lease mode explainer](pathname://../../explainers/lease-mode.html): a step-through diagram of what a lease keeps and what it costs.

Tested on a Moca Sandbox deployment at v0.12.0 with mocactl from main, 2026-12-09: `create --mode lease`
(from a terminal), `/tmp` kept between commands, `get`, `reset`, `mode per-exec`, and
`proc start`, `list`, `logs` and `stop` at `lease+processes`.
