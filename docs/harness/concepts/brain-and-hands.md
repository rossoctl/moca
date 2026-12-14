---
sidebar_position: 2
---

# Brain and hands

> **Preview.** The brain and hands split is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [What the sandbox can reach](#what-the-sandbox-can-reach).

The agent's **brain** is the worker process: the Pi agent loop, model calls, and the session log. Its
**hands** are the sandbox, where every command and file operation runs. They are separate processes,
usually on separate machines, joined by one narrow contract. This is what makes the sandbox disposable
and keeps model-controlled code away from the process that holds credentials and session state.

## What runs where

| In the worker (brain)                              | In the sandbox (hands)                                |
| -------------------------------------------------- | ----------------------------------------------------- |
| The Pi loop, model requests, tool selection        | `bash`, `read`, `write`, `edit`, `grep`, `ls`, `find` |
| The session log in Redis, leases, sandbox affinity | The session's working directory                       |
| The model credential for the turn                  | Nothing from the worker's environment                 |

In server mode the harness refuses to run a turn without a sandbox (`SandboxRequiredError`) unless an
operator sets `SH_LOCAL_TOOLS=1`, a single-tenant development switch that `MOCA_TENANCY=multi` refuses.
The worker also runs Pi with extensions, context files, skills and prompt templates switched off and a
private agent directory, so nothing on the worker's disk steers a turn (a promoted config bundle is
overlaid explicitly).

## The contract between them

The harness talks to a sandbox through a small transport interface (`exec`, `close`), implemented
over gRPC and a relay:

- The sandbox runs a `remote-worker` that **dials out** to the relay and keeps a bidirectional `Attach`
  stream open. It needs no inbound port, no kubeconfig and no model key.
- The harness sends `Exec` requests to the relay (`SandboxExec`) and the relay forwards them down the
  worker's stream. An `Exec` carries a command, optional stdin, a timeout, and a `workspace_key` (the
  session id).
- The worker streams output chunks back and finishes with an exit code and a `truncated` flag.

Because the sandbox dials out, it can live behind NAT, on another network, or on a laptop. The relay is a
single replica: a restart drops attached streams and fails in-flight execs, and recovery is a retry.

## Limits on what the hands return

Command output is capped at 8 MiB. A `bash` command that exceeds it is aborted with exit status 137 and
the marker `[output truncated]`; other tools return the truncated output with that marker, and a `read`
that would be truncated fails instead of returning partial bytes.
A command's default timeout is 30 minutes.

## The workspace

Each session gets its own directory under the sandbox's workspace root (`<root>/<sessionId>`),
selected by the `workspace_key`. The root the harness expects (`KAGENTI_SANDBOX_CWD`) must equal
the sandbox worker's `SH_WORKSPACE_ROOT` ([Configuration](../../reference/configuration.md)). The
per-session directory is **not a security boundary**: sessions on one sandbox share a Unix user
and container.

A workspace does not live forever:

- **Idle reclaim.** An idle workspace is deleted after `SH_WORKSPACE_IDLE` (30 minutes by default;
  the microVM installer and `deploy/k8s/setup.sh` set 8 hours).
- **Empty directories go sooner.** On a container worker, a per-session directory that is still
  empty `SH_WORKSPACE_EMPTY_IDLE` (15 minutes by default) after its last command is removed early,
  unless a process is still running in it. The session's next command re-creates it. A background
  process that is not in the directory when the sweep runs (or any background process, on a worker
  not running on Linux) is left in a deleted directory, and its later writes there fail. While a
  process of the worker's own user hides its working directory (a non-dumpable one, such as an
  ssh-agent style daemon), no empty directory is removed early, and the worker logs why.
- **A move resets it.** A session moved to another sandbox gets a fresh workspace.

**The next turn is told.** Whenever a session's workspace was reset, its next turn says so: a
streamed turn's first frame is `workspace_reset`, the turn's placement records it, and the model
gets a note that files from earlier turns are gone. The reason is `detached` or `retiered` for a
move ([Sandboxes and tiers](sandboxes-and-tiers.md#tiers-and-affinity)) and `reclaimed` for a reset
on the same sandbox. A queued turn has no stream, but its model still gets the note. The user's
prompt reaches the agent exactly as sent, so a `/skill:` or prompt-template call still works.

The harness detects a reclaim with a small marker file, `.moca-session`, at the root of the
workspace. It costs one extra command per turn. The file is left out of a templated session's patch
and, in a git repository, listed in `info/exclude`. The detection is a convention, not a guarantee:

- A session that deletes `.moca-session` itself is reported as reset on its next turn.
- A turn that fails or is aborted after finding a reset leaves it to be reported again on the next
  turn.
- On the first turn after a session is reopened from a compaction checkpoint, a reset is not
  reported (none is reported falsely).
- It needs a workspace per session. A container worker image old enough to run every session in
  one shared directory cannot report it.
- It does not prevent the reset: the workspace is still deleted after `SH_WORKSPACE_IDLE`.

## What the sandbox can reach

What is and is not enforced:

- Only `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ` cross from the harness into a sandbox command, and the
  sandbox worker removes its own settings (tokens, the relay address, `SH_*`, `MOCA_*`) from child
  environments. The model credential never reaches a sandbox.
- There is **no credentialed-egress proxy** for harness sandboxes yet. Network reach depends on the tier
  (see [Sandboxes and tiers](sandboxes-and-tiers.md)): on Kubernetes, container sandboxes reach the
  internet but not private ranges; on the single VM and in Compose they can reach anything the host can
  route to (on the VM, except the host itself); and microVM guests have no network device, reaching
  only `moca-egress`'s allowlist through the host's proxy, without credentials.
