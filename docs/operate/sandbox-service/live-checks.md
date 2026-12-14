---
sidebar_position: 10
title: Live smoke and template checks
description: The two end-to-end checks a Moca Sandbox operator runs against a live deployment — smoke.sh after a deploy or upgrade, templates-check.sh after a template change.
---

# Live smoke and template checks

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Limits operators must know](runbook.md#9-limits-operators-must-know).

Two scripts check a running deployment end to end, as real users. Run the live smoke after a
deploy or an upgrade, and the template check after you add or update a template. Both read only
the environment, never log in, never print a token, and delete only the sandboxes they created in
that run, even when they fail or are interrupted.

## Live smoke

`deploy/sbx/smoke.sh` checks the round trip, isolation between two users, long commands, deletion,
the janitor, and, where they are on, egress credentials and lease modes. Without `SBX_LIVE_SMOKE=1`
it prints one `SKIP` line and does nothing.

**Prepare two logins, once.** You need two GitHub accounts, both enrolled
([Adding or removing a user](runbook.md#4-adding-or-removing-a-user)), because step 2 checks that
one user cannot reach the other's sandbox. Each login lives in its own `HOME`:

```bash
mocactl sbx login --control-plane-url https://<api host>          # user A, in your own HOME
mkdir -p ~/sbx-smoke-b
HOME=~/sbx-smoke-b mocactl sbx login --control-plane-url https://<api host>   # user B
```

Log user B in from a browser session signed in to B's GitHub account (a private window works).
Both logins refresh themselves, so this lasts as long as a login normally does. Leave
`XDG_CONFIG_HOME` and `XDG_STATE_HOME` unset: the smoke runs `mocactl` with them unset.

**Run it:**

```bash
SBX_LIVE_SMOKE=1 SBX_API_URL=https://<api host> \
  SBX_SMOKE_HOME_A="$HOME" SBX_SMOKE_HOME_B=~/sbx-smoke-b \
  SBX_SMOKE_HOST=<host> deploy/sbx/smoke.sh
```

```
ok 1 - round trip: sbx up, run, put, pull --apply on a sample repository
ok 2 - two users: B is refused A's sandbox (404, PERMISSION_DENIED); one req_id from both gets each its own result
ok 3 - a command silent for 5 minutes completes
ok 4 - delete: the mint is refused at once; the kept token is cancelled at exp + leeway, then refused
ok 5 - claude fixes the failing test through mocactl sbx mcp; the tree is unchanged until pull --apply
ok 5 - opencode fixes the failing test through mocactl sbx mcp; the tree is unchanged until pull --apply # SKIP opencode not on PATH
ok 6 - the janitor frees a deleted sandbox's directory
ok 7 - egress credentials: the PAT works from the sandbox without being in it; the placeholder is inert; delete revokes # SKIP SBX_SMOKE_GITHUB_TOKEN_FILE and SBX_SMOKE_GITHUB_REPO not both set
ok 8 - lease mode: one guest across commands; an idle restart is noticed; reset and a downgrade end the lease # SKIP lease not allowed
ok 9 - lease+processes: a tracked process serves later commands; a downgrade to lease stops it # SKIP lease+processes not allowed
```

It exits 0 when every step is `ok` or skipped, 1 when any step is `not ok` (the line gives the
reason), and 2 on a usage or settings error, before any sandbox is touched. On a failure it keeps
its logs and prints their path.

**How long it takes.** About 25 minutes without step 6: step 3 runs a command that is silent for 5
minutes, and step 4 waits for a token to expire (one token lifetime plus the 30 s leeway). With step
6 it is closer to 70-90 minutes, because step 6 waits out the host's own janitor wait. `setup.sh`
keeps that wait at `max(60, SBX_TOKEN_TTL_MINUTES + 5)` minutes, raised past token lifetime + 30 s +
`SBX_IDLE_CEILING_S` when a lease mode is allowed: 91 min with 60-minute tokens and the default
ceiling. Step 8 adds about a minute where `lease` is allowed, and step 9 a few seconds where
`lease+processes` is.

| Variable                                                                 | Default                                      | What it is                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SBX_API_URL`                                                            | (required)                                   | `https://<api host>`                                                                                                                                                                                                                                                                                                                                                   |
| `SBX_SMOKE_HOME_A`, `SBX_SMOKE_HOME_B`                                   | (required)                                   | the two logged-in `HOME`s; they must be two different users                                                                                                                                                                                                                                                                                                            |
| `SBX_SMOKE_GITHUB_TOKEN_FILE`, `SBX_SMOKE_GITHUB_REPO`                   | (unset: step 7 is a SKIP)                    | step 7: a file holding a GitHub PAT (a fine-grained one that can push to the repository; one trailing newline is ignored; never an environment variable) and `OWNER/REPO`                                                                                                                                                                                              |
| `SBX_SMOKE_CRED_TTL`                                                     | `60`                                         | the egress credential cache TTL (`SH_EGRESS_CREDENTIAL_TTL_SECONDS`); step 7 waits this plus 5 s after deleting the credential                                                                                                                                                                                                                                         |
| `SBX_SMOKE_GITHUB_MCP`                                                   | (unset)                                      | `1`: step 7 also checks the `github-mcp` preset (`api.githubcopilot.com` must be in the host's egress allowlist)                                                                                                                                                                                                                                                       |
| `SBX_SMOKE_CRED_TWO_USERS`                                               | (unset)                                      | `1`, with `SBX_SMOKE_HOME_B`: step 7 also checks that user B's sandbox gets a 401 and a public clone works; otherwise that check is a SKIP                                                                                                                                                                                                                             |
| `SBX_SMOKE_TEMPLATE`                                                     | `default`                                    | the template every sandbox is created from                                                                                                                                                                                                                                                                                                                             |
| `SBX_SMOKE_STEPS`                                                        | `1,2,3,4,5,6,7,8,9`                          | the steps to run; `1,2,5` leaves out the slow ones                                                                                                                                                                                                                                                                                                                     |
| `SBX_SMOKE_AGENTS`                                                       | `claude,opencode`                            | the agents step 5 runs, headless; one not on `PATH` is a SKIP. Each needs its own login and model configured                                                                                                                                                                                                                                                           |
| `SBX_SMOKE_HOST`                                                         | (unset: step 6 is a SKIP)                    | an ssh target (`[user@]host`) for the template's KVM host, with passwordless `sudo`                                                                                                                                                                                                                                                                                    |
| `SBX_SMOKE_HOST_ENV_DIR`, `SBX_SMOKE_HOST_SRV`, `SBX_SMOKE_HOST_LIBEXEC` | `/etc/sbx`, `/srv/sbx`, `/usr/local/libexec` | that host's `SBX_ENV_DIR`, `SBX_SRV` and `SBX_LIBEXEC_DIR`, if `install-host.sh` was given others                                                                                                                                                                                                                                                                      |
| `SBX_SMOKE_JANITOR_AGE`                                                  | the host's own `SBX_JANITOR_AGE`             | step 6's janitor wait. The one run frees **every** workspace on the host terminated longer ago than this, other users' too, so it can only be lengthened: a value below the host's wait (which `setup.sh` keeps above the token lifetime + 30 s) is refused. Step 6 waits until its own deletion is that old: the host's wait, 65 min by default with 60-minute tokens |
| `MOCACTL`                                                                | (unset: installed from the `edge` channel)   | a `mocactl` to test instead, such as a local build (`packages/mocactl/dist/mocactl.mjs`)                                                                                                                                                                                                                                                                               |
| `SBX_SMOKE_PYTHON`                                                       | `python3`                                    | Python 3.10+ with `grpcio` and `grpcio-tools` (steps 2 and 4 use `docs/api/examples/sandbox_v1_client.py`). It also runs the sample repository's tests locally                                                                                                                                                                                                         |

**Step 7 (egress credentials, `SBX_EGRESS_CREDENTIALS=1`)** runs alone with only user A's login:

```bash
SBX_LIVE_SMOKE=1 SBX_API_URL=https://<api host> SBX_SMOKE_HOME_A="$HOME" SBX_SMOKE_STEPS=7 \
  SBX_SMOKE_GITHUB_TOKEN_FILE=~/.sbx-smoke-pat SBX_SMOKE_GITHUB_REPO=<owner>/<repo> deploy/sbx/smoke.sh
```

`SBX_SMOKE_HOME_B` stays required for steps 1 to 6. Step 7 prints the PAT nowhere and passes it to
`mocactl` on stdin only. Its trap deletes the credentials (`smoke-<ts>-<pid>-gh` and `-gh-mcp`,
named per run so two runs as the same user cannot revoke one another), the remote branch
`sbx-smoke-<ts>` and the sandboxes, even on failure.

**Steps 8 and 9 (lease modes)** each run alone with only user A's login:

```bash
SBX_LIVE_SMOKE=1 SBX_API_URL=https://<api host> SBX_SMOKE_HOME_A="$HOME" SBX_SMOKE_STEPS=8 \
  deploy/sbx/smoke.sh
SBX_LIVE_SMOKE=1 SBX_API_URL=https://<api host> SBX_SMOKE_HOME_A="$HOME" SBX_SMOKE_STEPS=9 \
  deploy/sbx/smoke.sh
```

- **Step 8** needs a deployment that allows `lease`, and a template whose worker's snapshot
  advertises `lease-v1`.
- **Step 9** needs a deployment that allows `lease+processes`, and a template whose worker's
  snapshot advertises `lease-v1` and `lease-processes-v1` and has `python3` and `curl`. A worker
  without process support (no `sbx:lease-processes-v1` in its Hello) makes `proc start` fail
  ("tracked processes are not available on this sandbox's worker yet"): a `not ok 9`.
- **Where a mode is not allowed,** the create is refused with 403 `mode_not_allowed`, and the step
  is a SKIP (`# SKIP lease not allowed`, `# SKIP lease+processes not allowed`). The default
  `SBX_MODES_ALLOWED` allows both ([Lease mode](settings.md#lease-mode)).
- **`SBX_MODES_ALLOWED` is deployment-wide.** On a deployment that does not list a mode, listing it
  for the smoke lets every enrolled user create sandboxes in that mode. Run the step on a test
  deployment there, or list the mode for the run only and set `SBX_MODES_ALLOWED` back afterwards
  (a re-run of `setup.sh`; the next token mint then moves any lease sandbox left to an allowed
  mode).
- **They need a terminal.** The create is an upgrade, which `mocactl` takes only from a terminal, so
  each step runs it under `script` (util-linux `script -qec` on Linux, the BSD `script -q` on
  macOS), which must be on `PATH`. The rest of step 9 needs no terminal.

**What each step does:**

1. Creates a sample repository with one failing test, runs `sbx up`, and checks that `sbx run`
   fails the suite. It `sbx put`s the fix and checks that the suite passes in the sandbox, that the
   local tree is unchanged and its suite still fails, and that the local suite passes after
   `sbx pull --apply`.
2. Checks that user B's `sbx token` and `sbx env` for A's sandbox both say `no such sandbox`, and
   that B's token with A's sandbox and workspace key is `PERMISSION_DENIED`. Then A and B each send
   the same `req_id` and the same command at once, each to a sandbox of their own from the same
   template, and each must read its own sandbox's file.
3. Runs `sbx run --timeout 400 -- sh -c 'sleep 300; echo survived'`, which must print `survived`.
4. Mints a token and keeps it, deletes the sandbox, and checks that the next mint is refused
   (`sandbox was deleted`) while the kept token still runs `true`. 20 s before the token's `exp` it
   starts a command that would run past `exp`. That command must be cancelled
   (`DEADLINE_EXCEEDED`) at `exp` plus 30 s. By this machine's clock, anything from 15 to 60 s
   after `exp` passes, to allow for clock skew. After that, the token must be refused
   (`UNAUTHENTICATED`).
5. For each agent, in a fresh sample repository after `sbx up`: `sbx doctor`'s agent-config check
   must pass. Then `claude -p "…" --mcp-config .mcp.json --strict-mcp-config` or
   `opencode run "…"` runs, with the smoke's `mocactl` first on `PATH` (logged in as user A) for
   the `mocactl sbx mcp` it starts. The flight recorder must show the agent's calls, and
   `git status --porcelain` must be the same as right after `sbx up`. The local suite must still
   fail, then pass after `sbx pull --apply`.
6. Deletes a sandbox (step 4's, if that ran), checks that its directory
   `<SBX_SRV>/workspaces/<worker>/<id>` exists on the host, and runs the installed janitor once:
   `ssh <host> sudo -n bash -s`, which sources `janitor.env` and then runs
   `/usr/local/libexec/sbx-janitor.sh` with the host's own `SBX_JANITOR_AGE` (or a longer
   `SBX_SMOKE_JANITOR_AGE`), after waiting until the deletion is that old. The installed timer and
   its settings are not changed. After the run, the directory must be gone.
7. Needs the two GitHub variables, else it is a SKIP. User A stores the PAT
   (`credentials add <run>-gh --preset github`, on stdin from the file). In A's sandbox it clones
   the repository, commits, pushes `sbx-smoke-<ts>` and deletes it, and checks that `gh api user`
   (or `curl`, without `gh`) names the PAT's owner. The placeholder sent from this machine must get
   a 401. User A deletes the credential, the step waits `SBX_SMOKE_CRED_TTL` + 5 s, and the sandbox
   must get a 401. Optionally `github-mcp`, and B's sandbox (401, public clone ok).
8. Creates a sandbox with `sbx create --mode lease --idle-timeout 30 --json` under `script`, and
   checks that its `set_mode` was applied and that `sbx get --json` shows the epoch known and no
   lease yet. It runs `sh -c 'echo warm > /tmp/lease-smoke'`, and then `cat /tmp/lease-smoke` must
   print `warm`: the same guest. After 45 s idle the same `cat` must fail (exit 1), with
   `[sandbox] guest restarted (idle, <HH:MM>): ...` on stderr. `sbx reset` must print
   `lease ended (reset)`, and after one more command `sbx mode per-exec` must print
   `lease ended (mode_change)`, both on stdout. Then it deletes the sandbox.
9. Creates a sandbox with `sbx create --mode lease+processes --json` under `script`, and checks that
   its `set_mode` was applied. `sbx proc start --name web` of
   `python3 -m http.server 8080 --bind 127.0.0.1` must print `p<id> web pid <n>`. A later `sbx run`
   of `curl -s --max-time 5 http://127.0.0.1:8080/` must get the directory listing: the tracked
   process outlived the command that started it (10 tries, 1 s apart, each up to 5 s, while the
   server binds). `sbx proc list` must show `web` running with that pid, and `sbx mode lease` must
   print `stopped 1 tracked process: web (pid <n>)` on stdout. The same `curl` must then fail. Then
   it deletes the sandbox.

**What it cannot check for you.** The agents' own logs (kept on a failure) show whether an agent
fixed the test by the shortest route, or tried its local tools first and was denied. It does not
check that a `--no-egress` guest has no network.

## Checking the templates

`deploy/sbx/templates-check.sh` checks that a client gets the template it chose: the list, a create
of each template, each sandbox's token naming its own template's worker, a command in each
answering on its template's image, a token refused at another template's worker, and `sbx up`
refusing a bound sandbox of another template. Run it after adding or updating a template. Without
`SBX_LIVE_CHECK=1` it does nothing.

```bash
SBX_LIVE_CHECK=1 SBX_API_URL=https://<api host> \
  SBX_CHECK_HOME_A=<home A> SBX_CHECK_HOME_B=<home B> SBX_CHECK_TEMPLATES=default,<template> \
  SBX_CHECK_PROBE_<TEMPLATE>='<a command that prints yes only on that template>' \
  deploy/sbx/templates-check.sh
```

- **The two `HOME`s** are two enrolled users' logins, prepared as for the [live smoke](#live-smoke).
- **Each `SBX_CHECK_PROBE_<ID>`** (the id upper-cased, dashes as underscores) runs in every
  template's sandboxes. It must print `yes` in its own template's and anything else in the
  others'. For a SWE-bench template, for example, check the testbed's baseline commit and the
  testbed's Python.
- **`SBX_CHECK_EXEC=0`** checks the control plane alone, before any worker is installed.
- **The direct-client check** (a token sent to another template's worker) needs
  `SBX_CHECK_PYTHON`, a Python 3.10+ with `grpcio` and `grpcio-tools`, and is a SKIP without it.
- `--help` lists every input and check. It runs on bash 3.2 too.

```
ok 1 - list: default, <template> (no worker ids)
ok 2 - create: one sandbox per template, each recording its template; an unknown template is refused (…)
ok 3 - routing: each template's sandboxes go to its own worker: default->… <template>->…; two default sandboxes share it, with their own workspaces
ok 4 - hands: each sandbox answers on its template's image: …
ok 5 - isolation: a default sandbox's token sent to <template>'s worker (…) is PERMISSION_DENIED
ok 6 - isolation: user B gets 'no such sandbox' for user A's default sandbox (env and token)
ok 7 - up: a repository bound to a default sandbox refuses sbx up --template <template>
```

It exits 0 when every check is `ok` or skipped, 1 when any is `not ok` (the line gives the reason),
and 2 on a usage or settings error, before any sandbox is touched.
