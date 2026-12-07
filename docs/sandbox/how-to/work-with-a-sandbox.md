---
sidebar_position: 5
---

# Work with a sandbox

> **Preview.** The sandbox service is implemented, but not yet declared Stable; interfaces and
> limits may change.

- **Each call is a fresh VM.** Files under `/workspace` persist from one call to the next; nothing
  else does. No process survives a call: a server, a watcher or a background job started in one
  call is gone in the next. Chain the steps into one command instead (`make build && make test`).
- **No network of its own.** A template with egress reaches only the hosts your operator
  allowlisted, through a proxy (anything else answers `403 destination_denied`); one without
  egress reaches nothing. A package installs only from a registry on the allowlist: the default
  one carries the common registries (PyPI, npm, crates.io, the Go module proxy), but your operator
  may have changed it. The templates carry the toolchains: `mocactl sbx templates list` lists them, with
  their tools, and `mocactl sbx policy` lists each profile's egress. A refused request's body says
  that the host is not on the sandbox's egress allowlist; retrying does not help. That body shows
  only for plain-HTTP requests and clients that print it: an HTTPS request is refused at its
  `CONNECT`, so most clients (curl, git, pip) show just `403` or `CONNECT tunnel failed`, and the
  agent learns the rule from its sandbox instructions instead. To have a host
  added, ask your operator and name the host: `mocactl sbx egress` lists the hosts your sandbox
  reached and the ones it was refused. The service's own URL, opened in a browser or with `curl`,
  says the same and how to get `mocactl`.
- **One command at a time per sandbox.** The sandbox runs one call at a time, so batch the work:
  read several files in one call, run the whole test suite in one call. The agent's tools refuse a
  call that would wait more than 30 s behind another one with `sandbox busy: … retry later`, and
  the service refuses a third call in flight on one sandbox (from another terminal, say) the same
  way. The `CLAUDE.md`/`AGENTS.md` block tells the agent all of this.
- **Your secrets are not pushed.** `up` and `push` leave out `.env*`, `*.pem`, `*.key` and `id_*`
  files, and say so (`--include-secrets` pushes them; don't). Everything else that git would
  commit, plus your untracked files that are not ignored, is pushed.
- **Push again after you change files locally:**

  ```bash
  mocactl sbx push
  ```

  `push` replaces the sandbox's tree with yours. It refuses while the sandbox has changes you have
  not pulled; pull them first, or `mocactl sbx push --force` to discard them. `up` on a sandbox with
  changes not yet pulled leaves it unpushed, with a warning, and still succeeds. What is sent is
  always the **whole work tree**, whatever directory you run `up` or `push` from; run from a
  subdirectory, both say so before pushing.

- **Run a command yourself:**

  ```bash
  mocactl sbx run -- python3 -m unittest
  mocactl sbx run -- sh -c 'cd src && ls | wc -l'
  echo 'make test 2>&1 | tail -20' | mocactl sbx run
  ```

  `run -- CMD…` quotes each argument, so it runs exactly what you typed: use stdin or
  `-- sh -c '…'` for pipes, variables and globs. It exits with the command's own code, 124 when the
  command timed out, and 125 when the sandbox itself failed. A command the sandbox refused before
  starting it, for want of capacity (busy, or the template's worker at its memory budget), is sent
  again after a short backoff, up to `MOCACTL_SBX_BUSY_RETRIES` times (default 4, at most 20, 0 for none):
  nothing ran, so it still runs at most once. Refused every time, `run` (and `put`) exits 75; interrupted while waiting, 130. Like `ssh`, it passes the remote
  side's terminal escape sequences through to your terminal.

- **A command may wait for its worker.** On a host short of memory, the idle worker of a
  personal template can be stopped to make room for a system-wide one
  ([When memory is short](../concepts/templates.md#when-memory-is-short)); it is never stopped
  while it runs a command. Your workspace is kept. The next `run`, `exec` or `up` waits for the
  worker to start again, for up to 10 minutes, saying so on stderr
  (`…; waiting 30 s for the template's worker`), then runs the command once; Ctrl-C ends the
  wait. A command sent while the worker was stopping is sent once more after the wait: it had not
  started. To avoid the wait for a template many people use, ask an admin to make it system-wide
  ([Make your own templates](templates.md#if-your-template-was-stopped-to-make-room)).

- **Write a file into the sandbox** from stdin:

  ```bash
  mocactl sbx put data/fixture.json < fixture.json
  ```

  `put` writes only under `/workspace` (a relative path is taken from there). Stdin carries at
  most 14 MiB; for a larger file, name it with `--fromfile` instead of redirecting it, and `put`
  sends it in 14 MiB parts, writing the target only once every part has arrived:

  ```bash
  mocactl sbx put data/archive.bin --fromfile ./archive.bin
  ```

## Long jobs

One command runs for at most the sandbox token's lifetime minus 60 s: 14 minutes by default, and
59 minutes on any deployment ([Limits](../concepts/limits.md)). Nothing but `/workspace` carries
over to the next command, so a job started in the background (`&`, `nohup`, `setsid`) does not
outlive its command either. Run a longer job as steps that each finish under the cap, and keep the
progress in `/workspace`, so that each command picks up where the last one stopped.

A step script, in your tree (pushed with it) or written with `mocactl sbx put step.sh < step.sh`:

```bash
# step.sh: run the next step not yet done, then exit 10 (more to do) or 0 (all done).
mkdir -p .progress
for s in 1 2 3 4 5 6; do
  [ -e ".progress/$s.done" ] && continue
  make "part$s" > ".progress/$s.log" 2>&1 || exit 1
  touch ".progress/$s.done"
  exit 10
done
exit 0
```

And the loop on your machine, one command per step:

```bash
while :; do
  mocactl sbx run --sandbox <sandbox id> --timeout 600 -- sh step.sh
  code=$?
  [ "$code" -eq 10 ] && continue   # one step done, more to go
  [ "$code" -eq 0 ] && break       # every step done
  echo "step failed (exit $code): see .progress/ in the sandbox"; break
done
```

Pick a `--timeout` each step fits in, under the cap. A step that times out (124) or whose sandbox
failed (125) leaves no `.done` marker, so running the loop again repeats that step: make each step
safe to run again, or have it save its own checkpoint under `/workspace` and resume from it. A tool
that already checkpoints (a test runner that can skip what passed, a build that keeps its outputs
in `/workspace`) needs no marker files: run it again until it finishes.

The other way for work that outlives one command is a tracked process at `lease+processes`
([lease mode](lease-mode.md)), if your deployment allows it.
