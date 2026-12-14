---
sidebar_position: 5
---

# Work with a sandbox

> **Preview.** The sandbox service is implemented, but not yet declared Stable; interfaces and
> limits may change.

This page shows how to run commands in a sandbox yourself, copy files into it, reach the network
from it, and run jobs longer than one command allows. Every command below acts on the sandbox
bound to the current repository; `--sandbox <id or name>` names another one.

## What a sandbox keeps

- **Each command runs in a fresh VM.** Files under `/workspace` persist from one command to the
  next; nothing else does. No process outlives its command: start a server, a watcher or a
  background job and chain the work that needs it into the same command
  (`make build && make test`). To keep a VM between commands, use
  [lease mode](lease-mode.md).
- **One command at a time.** A sandbox runs one call at a time, so batch the work: read several
  files in one call, run the whole test suite in one call. The agent's tools refuse a call that
  would wait more than 30 s behind another one (`sandbox busy: … retry later`), and the service
  refuses a third call in flight on one sandbox (from another terminal, say) the same way.

## Run a command

```bash
mocactl sbx run -- python3 -m unittest
```

`run -- CMD…` quotes each word, so it runs exactly what you typed. For pipes, variables and
globs, use `sh -c` or stdin:

```bash
mocactl sbx run -- sh -c 'cd src && ls | wc -l'
echo 'make test 2>&1 | tail -20' | mocactl sbx run
```

Like `ssh`, `run` passes the remote side's terminal escape sequences through to your terminal.
It exits with the command's own exit code, or:

| Exit  | Means                                                                                  |
| ----- | -------------------------------------------------------------------------------------- |
| `124` | The command timed out (`--timeout S`, at most the sandbox token's lifetime minus 60 s) |
| `125` | The sandbox failed                                                                     |
| `75`  | The sandbox refused the command for want of capacity, every try; nothing ran           |
| `130` | You pressed Ctrl-C                                                                     |

A command refused before it started is sent again after a short backoff, up to
`MOCACTL_SBX_BUSY_RETRIES` times (default 4, at most 20, 0 for none), so it still runs at most
once.

## Copy a file in

`put` writes stdin to a path under `/workspace`; a relative path starts there:

```bash
mocactl sbx put data/fixture.json < fixture.json
```

Stdin carries at most 14 MiB. For a larger file, name it with `--fromfile`, and `put` sends it in
14 MiB parts, writing the target only once every part has arrived:

```bash
mocactl sbx put data/archive.bin --fromfile ./archive.bin
```

To copy a file out, print it: `mocactl sbx run -- cat data/report.txt > report.txt`. To send
your whole working tree again, see [Send local edits](push-and-pull.md#send-local-edits-to-the-sandbox).

## Reach the network

The VM has no network device of its own. A template with egress reaches only the hosts the
deployment allowlists, through a proxy on the KVM host; a template without egress reaches
nothing.

- **See what you may reach.** `mocactl sbx policy` lists each profile's egress, and
  `mocactl sbx templates list` lists the templates, with a description of each. The default
  allowlist carries the common package registries (PyPI, npm, crates.io, the Go module proxy), but
  your operator may have changed it.
- **Recognize a refusal.** A host not on the allowlist is refused at the proxy. Most clients show
  only `403` or `CONNECT tunnel failed`:

  ```text
  curl: (56) Received HTTP code 403 from proxy after CONNECT
  ```

  A plain-HTTP request gets a body saying the host is not on the sandbox's egress allowlist
  (`403 destination_denied`). Retrying does not help. Ask your operator to add the host, and name
  it.

- **See what the sandbox reached.** `mocactl sbx egress` lists the hosts it connected to and the
  ones it was refused, from the host's egress records. Records exist for every sandbox on a worker
  the host runs: on a template your operator declared, such as `default`, as well as one built with
  `mocactl sbx templates create`.
- **Call a service with your credentials.** See [Use credentials](egress-credentials.md).

## Wait for a stopped worker

On a host short of memory, the idle worker of a personal template can be stopped to make room for
a system-wide one ([When memory is short](../concepts/templates.md#when-memory-is-short)). Your
workspace is kept. The next command such as `run`, `put`, `push`, `pull`, `status`, `proc`, `mode`
or `up` waits up to 10 minutes for the worker to start again, and says so on stderr:

```text
sbx: template 'my-python' is unavailable: retry after the wait; waiting 30 s for the template's worker
```

An agent's tool call and `rm`'s check wait at most a minute, then fail with the reason; call again
later.

A worker is never stopped while it runs a command, and a command sent while it was stopping is
sent once more after the wait, since it had not started. Ctrl-C ends the wait. To avoid it for a template many people use, ask an admin to make it
system-wide ([Make your own templates](templates.md#if-your-template-was-stopped-to-make-room)).

## Run a long job

One command runs for at most the sandbox token's lifetime minus 60 s: 14 minutes by default, and
59 minutes on any deployment ([Limits](../concepts/limits.md)). A job started in the background
(`&`, `nohup`, `setsid`) does not outlive its command either. There are two ways past the cap:

- **A tracked process, in `lease+processes` mode.** The job runs on in the sandbox's guest after
  the command that started it returns, for up to 4 hours from the start of the lease, plus up to
  30 minutes' grace (unless your operator changed them). Deployments allow this mode by default
  from v0.13.0, but a sandbox uses it only once you pick it.
- **Steps that each finish under the cap**, with the progress kept in `/workspace`. This works in
  the default `per-exec` mode, on any deployment, for a job of any length that can stop and resume.

### As a tracked process (`lease+processes`)

Switch the sandbox to `lease+processes` (from a terminal: a mode upgrade is refused elsewhere),
with the longest idle timeout your deployment allows (1800 s unless your operator changed
`SBX_IDLE_CEILING_S`):

```bash
mocactl sbx mode lease+processes --idle-timeout 1800
```

Start the job as a tracked process, with its output in a file under `/workspace`, then check on it
until it is no longer running:

```bash
mocactl sbx proc start --name tests -- sh -c 'make test > test.log 2>&1'
while mocactl sbx proc list | grep -q ' tests (pid [0-9]*): running'; do sleep 600; done
mocactl sbx proc list                   # tests (pid N): exited(0) when it passed
mocactl sbx run -- tail -20 test.log
```

- **Keep checking more often than the idle timeout.** The lease, and the tracked process with it,
  ends after the idle timeout without a command, even while the process runs. `proc list` is a
  command, so a check every 10 minutes keeps a 1800 s lease alive; `mocactl sbx get` is not.
- **The lease's maximum duration still applies.** After 4 hours (`SH_LEASE_MAX_DURATION_L2_S` on
  the workers) the lease is _expiring_ and ends at its next idle moment, or after the grace
  (`SH_LEASE_GRACE_S`, 30 minutes) at the latest, and its tracked processes end with it. A job
  that needs longer still has to checkpoint, as below.
- **A lease that ends for any reason** (idle, the host short of memory, a worker restart; see
  [When a lease ends](lease-mode.md#when-a-lease-ends)) takes its tracked processes with it, and
  only `/workspace` is kept: write the job's output and progress there.
- **Your deployment may not allow it.** An operator can narrow the modes a sandbox may pick
  (`SBX_MODES_ALLOWED`, [the settings reference](../../operate/sandbox-service/settings.md#lease-mode));
  `mode` is then refused (`mode_not_allowed`), and only the steps below work.

Back to `per-exec` when you are done: `mocactl sbx mode per-exec` ends the lease. The flags and
the rest of lease mode: [Keep a guest between commands](lease-mode.md).

### As steps (`per-exec`)

Run the job as steps that each finish under the cap, and keep the progress in `/workspace`.

1. Write a step script, in your tree (pushed with it) or with
   `mocactl sbx put step.sh < step.sh`. Each run does the next step not yet done, then exits 10
   (more to do) or 0 (all done):

   ```bash
   # step.sh
   mkdir -p .progress
   for s in 1 2 3 4 5 6; do
     [ -e ".progress/$s.done" ] && continue
     make "part$s" > ".progress/$s.log" 2>&1 || exit 1
     touch ".progress/$s.done"
     exit 10
   done
   exit 0
   ```

2. Run it in a loop on your machine, one command per step:

   ```bash
   while :; do
     mocactl sbx run --timeout 600 -- sh step.sh
     code=$?
     [ "$code" -eq 10 ] && continue   # one step done, more to go
     [ "$code" -eq 0 ] && break       # every step done
     echo "step failed (exit $code): see .progress/ in the sandbox"; break
   done
   ```

Pick a `--timeout` each step fits in. A step that times out (124) or whose sandbox failed (125)
leaves no `.done` marker, and the loop stops; running the loop again repeats that step, so make
each step safe to run again. A tool
that already checkpoints (a test runner that skips what passed, a build that keeps its outputs in
`/workspace`) needs no markers: run it again until it finishes.

Tested on a sandbox service at v0.12.0 with mocactl from main, 2026-12-09: `run` and its exit
codes 7 and 124, `put` with stdin and `--fromfile`, `/workspace` persistence, an egress refusal,
and the long-job loop. The worker wait and the tracked-process loop are _(unverified)_.
