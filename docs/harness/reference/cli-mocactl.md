---
sidebar_position: 1
---

# `mocactl` command reference

> **Preview.** `mocactl` is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Use mocactl, Troubleshooting](../how-to/use-mocactl.md#troubleshooting).

Every `mocactl` command, flag, exit code and file, for Moca Harness. Install it with the
[one-line installer](../how-to/use-mocactl.md#install-and-run-it); how to use it is
[Use mocactl](../how-to/use-mocactl.md). `mocactl` talks to the control plane, which tells it where
the harness is. Moca Sandbox's commands are [`mocactl sbx`](../../sandbox/reference/cli-sbx.md).

## Usage

`mocactl` and `mocactl --help` print a summary: what mocactl is and its commands, one line each.
The block below is every command's syntax, taken from the CLI's own help text.
`mocactl COMMAND --help` prints only that command's part of it.

<!-- BEGIN GENERATED: mocactl --help -->

```text
usage:
  mocactl harness [--setup] [--no-animation]     interactive terminal UI (--setup: run the first-start
                                                 setup again: the server form, then login and
                                                 credential, each skipped when already done;
                                                 --no-animation: a still spinner)
  mocactl --version                              print this build's version as "CLI version: V" (a
                                                 release tag, edge-<sha>, or dev-<sha> from a source
                                                 checkout), then each configured control plane's
                                                 (harness and sandbox service) version and URL, or
                                                 unreachable
  mocactl login [--no-browser]                   log in with the GitHub device flow (in a local
                                                 terminal: copies the code, opens the browser;
                                                 --no-browser: only prints the URL and the code)
  mocactl login --test-user N                    log in as test user N (needs the control plane's
                                                 SH_TEST_USERS; secret in MOCA_TEST_USER_SECRET)
  mocactl logout [--all]                         end this login (--all: every login of yours)
  mocactl auth token [--json]                    print a valid API token, refreshing if needed
                                                 (exit 3: log in first; 4: control plane unreachable)
  mocactl doctor [--json]                        check the setup; one fix per failure
  mocactl run "prompt" [--session ID | --new] [--option key=value ...] [--json]
                                                 run one turn and print its reply: in session ID
                                                 (--session), or in a new session (--new, the
                                                 default); --option sets a new session's model,
                                                 inferenceCredential, sandboxTier or sandboxTemplate
                                                 (repeatable; other keys are ignored; with several
                                                 inference credentials and none given, refused,
                                                 naming them; the others not given take the
                                                 server's default; ignored with --session)
  mocactl run "prompt" --config DIGEST            start the new session with a promoted config bundle
  mocactl run "prompt" --show-tools              print each tool call the turn makes, between its
                                                 text (not with --json, which streams the frames)
  mocactl run "prompt" --record F                append one NDJSON line per HTTP attempt to F (0600):
                                                 path, status, times, ids; a stream's bytes, sha256
                                                 and frame count; never a token, host, prompt,
                                                 reply or patch (kept as sha256 or length)
  mocactl promote DIR [--dry-run] [--json]       upload DIR's .claude/skills and .claude/commands
                                                 (--dry-run: build and report, upload nothing)
  mocactl bundles list [--json]                  your own stored bundles, newest first
  mocactl bundles delete DIGEST [--json]         delete a bundle you promoted and free its budget
  mocactl sbx …                                  the sandbox service, workspaces in isolated VMs for your agent: login, up, pull, rm (mocactl sbx --help)
  mocactl sessions [--json]                      list your sessions
  mocactl sessions delete ID [--json]
  mocactl credentials [--json]                   list your credentials (never their secrets)
  mocactl credentials add NAME --host HOST [--host HOST ...] [--kind KIND] [--consumer CONSUMER]
      [--endpoint URL] [--json]                  the secret is read from stdin; --host: a host it is
                                                 sent to (repeatable, or a comma list); --kind:
                                                 bearer (default), api-key, oauth2-token or basic
                                                 (stdin is username=... and password=... lines;
                                                 basic needs --consumer sandbox-egress or
                                                 control-plane: inference takes one secret);
                                                 --consumer: inference (default: the model calls),
                                                 sandbox-egress or control-plane; --endpoint: the
                                                 model API URL it is for (inference only)
  mocactl credentials delete NAME [--json]
  mocactl spawn "prompt" [--config DIGEST] --kind prompt|solve
      [--repo URL --ref REF] [--tag T] [--label L] [--json]
                                                 fork a detached subagent (--kind prompt: it answers
                                                 in text; solve: it returns a patch to the
                                                 repository --repo at --ref, which solve needs;
                                                 --config: its session's promoted config bundle;
                                                 --tag groups spawns for subagents and watch;
                                                 --label names one dispatch within a --tag group,
                                                 surfaced on 'mocactl subagents --json' as label)
  mocactl spawn --prompt-file FILE [...]         read the prompt from FILE (UTF-8, trimmed); use when
                                                 the prompt would otherwise be awkward on argv
  mocactl spawn "prompt" --kind prompt --workload ID [--writable] [...]
                                                 run the subagent on the context of workload ID
                                                 (--workload needs --kind prompt; --writable: its
                                                 own copy, discarded after)
  mocactl spawn "prompt" --async [...]            dispatch as a cancellable async turn instead of a
                                                 local worker process (needs SH_ASYNC_DRAIN on the
                                                 deployment; not available with --workload)
  mocactl spawn "prompt" --require-approval [...]  park the subagent before it acts: it proposes
                                                 what it would do and waits for 'mocactl approve'
                                                 or 'mocactl reject'
  mocactl spawn "prompt" --max-concurrent N [...]
                                                 refuse the dispatch when N of your subagents are
                                                 already running (default 4)
  mocactl subagents [--tag T] [--json]            list spawned subagents + current state (--tag:
                                                 only those spawned with --tag T)
  mocactl watch [--tag T] [--since C] [--json]   one line per state change, until every watched
                                                 subagent is finished (--tag: only those spawned
                                                 with --tag T; --json: one JSON object per line,
                                                 for an agent's background monitor; --since
                                                 resumes the event stream after cursor C)
  mocactl get SESSIONID [--out DIR] [--json]      write result files + bounded summary (--out: into
                                                 DIR; default: the current directory)
  mocactl get SESSIONID --wait [--timeout S]     --wait: block until the result is there, then write
                                                 it (--timeout: at most S seconds, default 300;
                                                 exit 1 and status 'queued' if the
                                                 budget runs out, 'unknown' if the run is over
                                                 without one)
  mocactl approve SESSIONID [--gate N] [--feedback TEXT] [--json]
                                                 let a subagent paused for approval go ahead; prints
                                                 the turn it resumed as ('mocactl get SESSIONID'
                                                 shows what it proposed and the number --gate takes,
                                                 which is read off the paused run when the flag is
                                                 left out; --feedback: a note that reaches the
                                                 subagent)
  mocactl reject SESSIONID [--gate N] [--feedback TEXT] [--json]
                                                 refuse what the subagent proposed, and it carries
                                                 on from there (--feedback says what to do instead,
                                                 at most 4096 bytes; --gate as for approve)
  mocactl follow-up SESSIONID "prompt" [--out DIR] [--json]
                                                 send a second turn to a finished subagent, which
                                                 keeps the first turn's context; the result is
                                                 written to --out DIR (default: the current
                                                 directory) first, because a new turn overwrites it
  mocactl cancel SESSIONID [--json]              stop a subagent dispatched with 'spawn --async': a
                                                 queued turn never starts, a running one is asked to
                                                 stop and 'mocactl get SESSIONID' reports how it
                                                 ended (a subagent spawned without --async has no
                                                 turn record, and cannot be cancelled)
  mocactl mcp                                    serve the subagent commands (spawn, list, get,
                                                 follow_up, approve, reject, cancel) to a coding
                                                 agent as MCP tools over stdin/stdout, so it needs
                                                 no shell and parses no output; add it with
                                                 'claude mcp add moca -- mocactl mcp'
  mocactl workloads create --context FILE [--name NAME] [--json]
      [--sandboxes N [--mount read-only|writable]]
                                                 upload a context file (--context, made by
                                                 contextctl ctx pack) to a new workload; prints
                                                 its id (--name: the id; default: wl- and 8 hex
                                                 digits; --sandboxes: N
                                                 sandboxes of its own; --mount: its context on
                                                 their own volume, no per-run copy)
  mocactl workloads list [--json]                your own live workloads, newest first
  mocactl workloads get ID [--json]
  mocactl workloads delete ID [--json]           delete a workload and its context
flags for every command: --control-plane-url URL
  (the control plane says where the harness is; --harness-url URL overrides that)
--profile NAME: a second login on this machine, with its own config, auth and transcripts
  (or MOCACTL_PROFILE=NAME; the default profile is where it has always been)
MOCACTL_DEBUG=http: print each HTTP call's method, URL, status and time to stderr, with no header
  or body (every command but `harness`, which draws its screen there); a call made again within
  one command ends in [try N], so each run of a command starts again at 1
--json: print the result as JSON on stdout, for a script
```

<!-- END GENERATED: mocactl --help -->

`mocactl --version` prints `CLI version: V`, where `V` is a release tag or `edge-<sha>` (run from a
source checkout, `dev-<sha>`, with `-dirty` if tracked files differ, or `dev` where git can't say),
then the version and URL of each configured control plane, or `unreachable`.

All flags are accepted by one parser. An unknown flag, or a missing flag value, prints the usage and
exits 2. Some flags are always rejected (exit 2) outside their command: `--consumer`, `--host` and
`--endpoint` outside `credentials add`; `--kind` outside `credentials add` and `spawn`; `--config`
outside `run` and `spawn`; `--repo` and `--ref` outside `spawn`; `--tag` outside `spawn`,
`subagents` and `watch`; `--label` outside `spawn`; `--out`, `--wait` and `--timeout` outside `get`;
`--max-concurrent` outside `spawn`; `--workload` outside `spawn`; `--async` outside `spawn`;
`--prompt-file` outside `spawn`; `--record` outside `run`;
`--context`, `--name`, `--sandboxes` and `--mount` outside `workloads create`; and `--all` outside `logout`. Other flags a
command does not use are not rejected and may be ignored.

## Endpoints

For both URLs the order is: flag, then environment variable, then `config.json`. Trailing slashes are
trimmed and blank values count as unset.

| URL           | Flag                  | Environment            | Config key        |
| ------------- | --------------------- | ---------------------- | ----------------- |
| Control plane | `--control-plane-url` | `SH_CONTROL_PLANE_URL` | `controlPlaneUrl` |
| Harness       | `--harness-url`       | `SH_HARNESS_URL`       | `harnessUrl`      |

With no harness URL, `mocactl` asks the control plane (`GET /v1/discovery`), which advertises the
`SH_PUBLIC_HARNESS_URL` its operator set. Every command that talks to the control plane exits 2 with
`missing control-plane URL` if none is set.

The cached login belongs to one control plane, and is matched by endpoint rather than by spelling:
host case, an explicit `:80`/`:443` and a trailing slash all name the same control plane, so moving
between the flag, the environment variable and `config.json` keeps you logged in. A different
scheme, host, port or **path prefix** is a different control plane — its login is not used, and the
message (and `mocactl doctor`) then names the control plane the login on this machine is for.

## Exit codes

| Code  | Meaning                                                                          |
| ----- | -------------------------------------------------------------------------------- |
| `0`   | It worked                                                                        |
| `1`   | It failed (the turn, or the control plane refused)                               |
| `2`   | Usage or setup problem: bad flags, not logged in, no destination for the turn    |
| `130` | Cancelled (Ctrl-C)                                                               |
| `3`   | `auth token`: login required. `promote`: a credential would reach a shared store |
| `4`   | `auth token`: the control plane is unreachable                                   |

Output convention: stdout carries only the result, and all messages go to stderr. Times in tables are
UTC. Most commands that need a login print ``not logged in — run `mocactl login` first`` and exit 2, with
exceptions: a login that cannot be refreshed prints `the login could not be refreshed — is the control plane
reachable?` instead; `auth token` exits 3 (login required) or 4; `logout` while logged out exits 0; and
`promote --dry-run` skips the check.

## Commands

| Command                                                                                                                           | What it does and calls                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mocactl harness [--setup] [--no-animation]`                                                                                      | The interactive UI. `--setup` re-runs onboarding. Exits 2 when stdin is not a terminal                                                                                                                                                                                                                                                                                                                                   |
| `mocactl login`                                                                                                                   | GitHub device-flow login (`POST /v1/auth/device`, then polls `/v1/auth/device/token`). Prints the code to stderr                                                                                                                                                                                                                                                                                                         |
| `mocactl logout [--all]`                                                                                                          | Ends this login on the server (`POST /v1/auth/revoke`); `--all` ends all of yours (`/v1/auth/revoke-all`). The local file is cleared anyway                                                                                                                                                                                                                                                                              |
| `mocactl auth token [--json]`                                                                                                     | Prints a valid API token for scripts, refreshing if needed. `--json`: `{"token","expiresAt","subject"}`                                                                                                                                                                                                                                                                                                                  |
| `mocactl doctor [--json]`                                                                                                         | Seven ordered checks that stop at the first failure (below). Exit 1 if any fails                                                                                                                                                                                                                                                                                                                                         |
| `mocactl run "prompt" [--session ID \| --new] [--option k=v ...] [--config DIGEST] [--json] [--record F]`                         | Runs a turn. Continues `--session`, or starts a new session (`--new`, the default)                                                                                                                                                                                                                                                                                                                                       |
| `mocactl promote DIR [--dry-run] [--json]`                                                                                        | Builds a config bundle from `DIR/.claude` and uploads it (`POST /v1/config-bundles`). See [Promoting](../how-to/promote-claude-workflow.md)                                                                                                                                                                                                                                                                              |
| `mocactl bundles list [--json]`                                                                                                   | Lists the bundles you own, newest first (`GET /v1/config-bundles`). See below                                                                                                                                                                                                                                                                                                                                            |
| `mocactl bundles delete DIGEST [--json]`                                                                                          | Deletes a bundle you promoted (`DELETE /v1/config-bundles/{digest}`). `DIGEST` must be `sha256:` plus 64 hex characters                                                                                                                                                                                                                                                                                                  |
| `mocactl sessions [--json]`                                                                                                       | Lists every session you own (all pages of `GET /v1/sessions`)                                                                                                                                                                                                                                                                                                                                                            |
| `mocactl sessions delete ID [--json]`                                                                                             | Deletes a session and its local transcript. `status` is `deleted`, or `accepted` when a turn was in flight                                                                                                                                                                                                                                                                                                               |
| `mocactl credentials [--json]`                                                                                                    | Lists names, kinds, consumers, hosts and endpoints; never secrets                                                                                                                                                                                                                                                                                                                                                        |
| `printf %s "$KEY" \| mocactl credentials add NAME --host HOST [--host H ...] [--kind K] [--consumer C] [--endpoint URL] [--json]` | Stores a credential (`PUT /v1/credentials/{name}`). The secret is read from stdin and a terminal on stdin is refused                                                                                                                                                                                                                                                                                                     |
| `mocactl credentials delete NAME [--json]`                                                                                        | Deletes a credential; exit 1 if you own none of that name                                                                                                                                                                                                                                                                                                                                                                |
| `mocactl spawn "prompt" [--config DIGEST] --kind prompt\|solve [--repo URL --ref REF] [--tag T] [--label L] [--json]`             | Creates a session, writes a ledger record, forks a detached worker that holds a `POST /v1/runs`. Prints the sessionId on stdout. `--label` names one dispatch within a `--tag` group (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`), surfaced on `mocactl subagents --json` as `label`. Pass `--prompt-file FILE` (regular file, no symlinks, UTF-8, trimmed) instead of an inline prompt when the content would be awkward on argv |
| `mocactl subagents [--tag T] [--json]`                                                                                            | Lists spawned subagents from the ledger joined with `GET /runs/status`                                                                                                                                                                                                                                                                                                                                                   |
| `mocactl watch [--tag T] [--json]`                                                                                                | Prints one line per state change of the watched subagents and exits when every one is finished. See below                                                                                                                                                                                                                                                                                                                |
| `mocactl get SESSIONID [--out DIR] [--json]`                                                                                      | Fetches a terminal result from `GET /runs/status` and writes `<sid>.text` / `<sid>.verdict.json` / `<sid>.patch`                                                                                                                                                                                                                                                                                                         |
| `mocactl approve SESSIONID` / `mocactl reject SESSIONID` `[--gate N] [--feedback TEXT] [--json]`                                  | Answers a subagent parked at a gate (`spawn --require-approval`). See [Use mocactl](../how-to/use-mocactl.md#headless)                                                                                                                                                                                                                                                                                                   |
| `mocactl follow-up SESSIONID "prompt" [--out DIR] [--json]`                                                                       | Sends a finished subagent a second turn on the same session, after saving its current result. See [`follow-up`](#follow-up)                                                                                                                                                                                                                                                                                              |
| `mocactl cancel SESSIONID [--json]`                                                                                               | Stops a subagent spawned with `--async` (`DELETE /v1/sessions/{id}/turns/{turnId}`). A subagent spawned without `--async` cannot be cancelled                                                                                                                                                                                                                                                                            |
| `mocactl mcp`                                                                                                                     | Serves the subagent commands to a coding agent as MCP tools over stdin/stdout. See [Delegate from a coding agent](../how-to/delegate-from-coding-agent.md)                                                                                                                                                                                                                                                               |
| `mocactl workloads create --context FILE [--name NAME] [--sandboxes N [--mount read-only\|writable]] [--json]`                    | `POST /workloads` (with `sandboxes: {count: N}` and `workspace: {mount}` when given), uploads `FILE` to the returned grant, then `POST /workloads/{id}/activate`, and with `--sandboxes` waits until the workload is `ready`. Prints the workload id                                                                                                                                                                     |
| `mocactl workloads list [--json]`                                                                                                 | Lists your own live workloads, newest first (`GET /workloads`, following its cursor to the end). See [`workloads list`](#workloads-list)                                                                                                                                                                                                                                                                                 |
| `mocactl workloads get ID [--json]`                                                                                               | Reads a workload (`GET /workloads/{id}`)                                                                                                                                                                                                                                                                                                                                                                                 |
| `mocactl workloads delete ID [--json]`                                                                                            | Deletes a workload and its context (`DELETE /workloads/{id}`)                                                                                                                                                                                                                                                                                                                                                            |

### `run`

- The prompt is the positionals joined with spaces. Exit 2 for an empty prompt, `--new` with
  `--session`, `--config` with `--session` (a session's bundle is fixed at creation), a blank
  `--config`, or an `--option` without `=`.
- `--option` keys: `inferenceCredential=NAME`, `model=ID` and `sandboxTier=NAME`. `model` is listed from the chosen credential's endpoint, with the deployment default as the first choice; `mocactl run` never asks: with none given, the session runs on the deployment default (only the TUI's New Session form asks, even for a single listed model, the deployment default preselected unless a model was used last); `model=` (empty) also means the deployment default; an id the catalog does not list exits 2 (`unknown model 'X'; declared: …`), including an id a LiteLLM wildcard route such as `anthropic/*` would accept, because `GET /v1/models` lists only concrete models (switch to such an id with `/model X` in the TUI); when the endpoint cannot list its models, the id is sent as given and checked by the gateway at the first turn. An ambiguous or unknown choice for
  `inferenceCredential` exits 2 with the declared values. With several `sandboxTier` choices and none given,
  the tier is left unset for the server default; a value for a field that has no choices exits 2. Unknown
  keys are silently ignored, and `=x` (no key) exits 2. `--option` is ignored when resuming a session.
- Text mode streams the reply to stdout, and reports a `workspace_reset` to stderr.
- `--json` emits NDJSON: a first line `{"type":"session","sessionId":...}`, then one raw
  [turn frame](http-api.md#streaming-frames) per line.
- `--record F` appends one NDJSON line per HTTP attempt, to the control plane and to the harness
  (the login's refresh included), in the format below, with `command: "run"` and `endpoint`
  (`control-plane` or `harness`; `other` for a request under neither, its host unwritten). Kept:
  the path below that endpoint's base URL, the status, the session's id, model and times, the
  sandbox placement, `patchSha256` and `patchBytes`. Kept as their length: the prompt, the reply, a
  frame's text, the patch, a transcript, a message and other free text, a person's display name, a
  credential's hosts and endpoint. `--record` on any other top-level command exits 2.

### `--record F`

`mocactl run` and every `mocactl sbx` command that calls the API, except `sbx token`,
`sbx auth token`, `sbx login`, `sbx logout` and `sbx credentials` (they handle a secret on purpose,
and exit 2), take `--record F`.
It appends one JSON line per HTTP attempt to `F`:

| Field                                 | What it holds                                                                                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `command`, `invocation`               | The command (`run`, `sbx create`, …) and a UUID for this run of it                                                                                                                                                                                           |
| `seq`, `try`                          | The line's number in this invocation; 1, 2, … for the same method and path in a row (a retry)                                                                                                                                                                |
| `method`, `path`                      | The path relative to the endpoint's base URL, with its query; never the scheme or host                                                                                                                                                                       |
| `status` or `error`                   | The HTTP status, or a transport error's code or class (never its message)                                                                                                                                                                                    |
| `request`, `answer`                   | The JSON bodies, redacted (below); a body that is not JSON as its `length`                                                                                                                                                                                   |
| `requestAt`, `answerAt`, `retryAfter` | UTC times with milliseconds, and the `Retry-After` header when there is one                                                                                                                                                                                  |
| `stream`, `event: "stream_end"`       | A streamed answer (SSE or NDJSON) passes through live: its line has `stream: true` at the headers, and a `stream_end` line for the same `seq` gives `bytes`, `sha256`, `frames`, `endedAt`, and `error` or `closedBy: "reader"` when it did not end normally |

Never written: a token, a host or a URL. Token fields (`token`, `refreshToken`, `refresh_token`,
`sessionToken`, `apiToken`, `accessToken`), a gate record, a credential's `secret`, and any string
shaped like a JWT or a refresh token, under any field, are replaced by their `sha256:`; `execEndpoint`,
`execCa`, `harnessUrl`, a reason's `message`, a log, and any string that is an absolute URL by
`{"length": N}`. `F` is created `0600` and opened for appending; an existing `F` readable or
writable by anyone else, or not a regular file, exits 2 before any request. Each line is written
whole in one write; a line longer than `PIPE_BUF` takes a lock file `F.lock`, so several processes
can append to one record. `sbx run`, `put`, `push` and `pull` reach the sandbox over gRPC, which is
not recorded: the record holds their control-plane calls (the sandbox read, the token mint).
`sbx claude` and `sbx codex` record their own calls only, not those of the `mocactl sbx mcp`
server the agent starts.

### `workloads list`

Your own live workloads, newest first; nobody else's, and there is no route that lists another
user's. Takes no id: finding one without
already holding its id is the point, so `workloads list ID` exits 2.

- A table of `WORKLOAD STATUS TYPE SIZE SANDBOXES CREATED REVISION`. `CREATED` is relative
  (`4m ago`), `REVISION` is the first 12 characters, and `-` means unset — `CREATED` is `-` for a
  workload created before the harness recorded the field, which is also absent from the listing
  (see [Upgrading](../how-to/workloads.md#upgrading)).
- `--json` prints one document, `{"workloads": [...]}`, with `null` for what a workload lacks and
  `createdAt` in ISO 8601.
- With no workloads it says `no workloads` on stderr and prints no table, so
  `mocactl workloads list | wc -l` counts workloads; `--json` prints `{"workloads": []}`.
- A `deleting` workload is listed, because it still holds a quota unit; a `deleted` one is not,
  though `workloads get` still reads it for a day.
- `SANDBOXES` can lag: the listing never settles a `provisioning` workload (so listing N makes no
  provisioner calls). `workloads get ID` settles one.

### `credentials add`

`--host` is required and repeatable (a comma list also works). Defaults: `--kind bearer`,
`--consumer inference`. `--endpoint` is for the `inference` consumer only. Everything except the secret
is validated before stdin is read.

| Kind           | stdin                                       |
| -------------- | ------------------------------------------- |
| `bearer`       | The token, one line                         |
| `api-key`      | The key, one line                           |
| `oauth2-token` | The access token, one line                  |
| `basic`        | `username=…` and `password=…`, one per line |

Consumers are `inference`, `sandbox-egress` and `control-plane`. `basic` is not for inference; use it
with `--consumer sandbox-egress`. For the `inference` consumer, an Anthropic `sk-ant-api…` key under
a bearer kind (`bearer` or `oauth2-token`) is rejected, as is an `api.anthropic.com` endpoint with a
bearer kind holding anything but an Anthropic OAuth token. A Claude Pro/Max `sk-ant-oat…` OAuth token
works with kind `oauth2-token` (or `bearer`) and endpoint `https://api.anthropic.com` — and only
there: aimed at a gateway it is rejected before the credential is sent. That check needs the secret,
so it runs after stdin is read.

A subscription OAuth token is a per-caller credential: it runs the session under the Claude Code
identity (the `claude-code-20250219` beta and its system prompt), and consumer tokens are meant for
Anthropic's own apps — storing one here is your call about your own account's terms. The deployment's
shared operator fallback refuses them for exactly that reason: one subscription must not serve every
caller.

### `spawn`, `subagents`, `watch`, `get`

How to use them is in [Use mocactl](../how-to/use-mocactl.md#headless); this section covers only
reference details.

- `spawn` exit 2: empty prompt, prompt over 64 KiB, bundle digest not matching `sha256:<64 lowercase
hex>`, `--kind` other than `prompt`/`solve`, `--kind solve` without both `--repo` and `--ref`, or
  `--repo`/`--ref` on `--kind prompt`, `--workload` without `--kind prompt`, a workload id that
  is not a lowercase Kubernetes name of at most 50 characters, a `--label` outside
  `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, or `--prompt-file` combined with an inline prompt, pointing at
  a missing/unreadable path, a symlink, a non-regular file (FIFO, socket, device, directory), a
  file over 64 KiB, or an empty/whitespace-only file.
- `spawn` on a sync 503 `saturated`: the worker retries up to 3 times honoring `Retry-After`,
  bounded by a 5-minute wall budget; after that the ledger row is `failed` with
  `stateDetail: 'saturated — exhausted retries'`.
- `spawn --max-concurrent N` (default 4) refuses the dispatch, exit 1, when N of your subagents are
  already running — before the session is created and before the worker is forked, so a refused
  dispatch costs nothing. The count is of this machine's ledger rows that are both non-terminal and
  have a live child pid; a row whose child is gone holds no slot, so an unreconciled crash cannot
  wedge `spawn`. An `--async` row has no child, so it holds its slot until a `subagents` or `get`
  call reads the turn and records a terminal state. The server's own pool is the real bound (a sync
  503 `saturated`, retried as above). Exit 2 for an `N` that is not a whole number of at least 1.
- `spawn --async` dispatches the leaf as an async turn (`POST /v1/sessions/{id}/turns`) instead of
  forking a local worker that holds a synchronous `/v1/runs`. What it buys: a turn record, which is
  what makes a subagent cancellable, and no local process — nothing on this machine has to survive
  the command, so a laptop can close on a running subagent. The turn id is recorded in the ledger
  row and is what `subagents` and `get` read the leaf through from then on. Exit 2 with `--workload`:
  the control plane refuses a workload on the async path (501), so it is refused before the session
  is created. It needs `SH_ASYNC_DRAIN=1` on at least one worker of the deployment — that is off by
  default, and without a drain the turn sits `queued` until the server's reaper calls it `lost`.
  A row spawned with `--async` on another machine is invisible to this one's `get`: there is no
  ledger row to carry the turn id.
- `watch [--tag T]` prints one line per state change of the rows it watches — the same ledger rows
  `subagents` lists, read the same way (a `turnId` row through its turn, any other through
  `GET /runs/status`), and persisted the same way. The first sweep reports every row, so watching a
  batch that is already over says so rather than printing nothing; after that a row is printed only
  when its state or detail changes. It follows the owner-scoped event stream
  `GET /v1/events`, so a transition appears within about a second instead of at the next poll,
  and a turn that starts and finishes quickly still produces its `running` line. `--since C` resumes
  the stream after cursor `C`; every `--json` line carries the `cursor` of the event that produced
  it (`null` on a line from the fallback read), which is what a reattach hook stores. A cursor older
  than the server's retention window prints a note on stderr and the state comes from a read.
  Behind the stream is a 60 s read of every non-final row, which is what `watch` did before the
  stream existed and is still the whole answer for three cases: a synchronous row, which has no turn
  and therefore no events; a deployment whose control plane has no `/v1/events`, which is not an
  error; and an event the server lost. The ledger is re-read
  each sweep, so a `spawn --tag T` from another terminal joins a running `watch --tag T` — spawn
  some, watch, spawn more. It exits 0 once every watched row is `done`, `failed`, `paused` or
  `unknown`. `unknown` counts as finished even though it is not a terminal state: it is the client's
  "no result is coming" — a child that exited without writing one, past the 60 s result-write grace,
  or a status read that failed — so a read failure ends the watch with a line that says so instead
  of retrying silently; re-run it for another look. Ctrl-C exits 130, and the subagents keep
  running. There is no `--timeout`: every row reaches a finished state on its own (the sync path
  bounded by its child, an `--async` row by the server's reaper marking the turn `lost`), so wrap it
  in `timeout` if a script needs a hard cap. Exit 0 with a `no subagents` line on stderr when the
  ledger has no matching row.
- `get` exit 2: sessionId outside `[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]`, or `--timeout` without
  `--wait`, or a `--timeout` that is not a whole number of seconds of at least 1. Exit 0 only on
  `responded`/`done`/`solved`; `queued`/`paused`/`failed` exit 1.
- `get --wait [--timeout S]` blocks until the result is collectable instead of reading once, then
  writes and summarizes it exactly as a plain `get` does — one call, result inline, for a caller
  that spawns and collects in the same turn. It polls `GET /runs/status` every 2 s within an `S`
  budget (default 300, never overrun) and re-mints the session token as it nears expiry, since
  `SH_SESSION_TOKEN_TTL_SECONDS` also defaults to 300. On an `--async` row it polls
  `GET /v1/sessions/{id}/turns/{turnId}` instead, with the API token the command already holds, and
  fetches the reply and the patch from the turn's artifact routes once it has a result. It stops early, exit 1 and
  `status: "unknown"`, when the ledger says no result is coming: the row already went terminal
  client-side (a fork failure), or its child exited without writing one, past the 60 s
  result-write grace. On the budget running out the output is what a not-finished `get` has
  always printed — `status: "queued"`, exit 1 — so `queued` and `unknown` distinguish "not yet"
  from "never". Ctrl-C ends the wait with exit 130 and no error line, whether it lands during a
  poll or between two; the subagent itself keeps running, so a later `get` still collects it.
- `--json`:
  - `spawn` → `{"type":"session","sessionId","pid"}`, or `{"type":"session","sessionId","turnId"}`
    with `--async`, which has no local process to name.
  - `subagents` → `{"subagents":[{"sessionId","tag","label"?,"kind","state","detail","bundle","workload","writable"?,"submittedAt"}]}` (`label` and `writable` are present only on rows dispatched with them). The non-`--json` table columns are `SESSION TAG LABEL KIND STATE BUNDLE` (`-` on unlabeled rows).
  - `watch` → NDJSON, one event per line:
    `{"sessionId","tag","label"?,"kind","state","detail","cursor","at"}` (`at` is epoch
    milliseconds; `cursor` is the event this line came from, `null` on a line from the fallback
    read; the other fields are `subagents --json`'s, so one parser reads both). Without `--json` each line is
    `state  sessionId  [label or tag]  (detail)`, the state padded so the ids line up.
  - `get` → `{"sessionId","status","files":[…],"reason"?,"message"?}`, or
    `{"sessionId","status":"queued"}` with nothing to collect, or
    `{"sessionId","status":"unknown","detail"}` when `--wait` stops because no result is coming.

### `follow-up`

`mocactl follow-up SESSIONID "prompt"` sends a finished subagent a second turn on the same session,
so it keeps the first turn's context. It writes the current result to `--out DIR` (default: the
current directory) **before** dispatching, as the same files `get` writes, because a sync subagent
keeps one result record per session and the new turn overwrites it; `--json` lists them under
`files`. A record that has aged out prints `no result to preserve` and the follow-up goes ahead; a
result that could not be read refuses the follow-up. An `--async` subagent keeps each turn's
artifacts, so nothing is copied.

- The follow-up is always a prompt turn, and inherits the subagent's bundle, workload and
  `--require-approval`.
- It needs the subagent's ledger row on this machine. Exit 1 while the subagent is still `running`
  or parked at a gate. A sync subagent whose worker died is not refused once its process is gone and
  the 60 s grace has passed.
- Afterwards the ledger row describes the new turn: the same `tag` and `--label`, a new pid or turn
  id.

`mocactl run "prompt" --session ID` also continues a spawned session. It sends a `/v1/turn`, which
writes no leaf result, so the result `get` collects is not overwritten.

### `workloads`

See [Delegate with context](../how-to/use-mocactl.md#delegate-with-context) and
[Context Service and workloads](../how-to/workloads.md). The routes are on the harness and take the API
token.

- `create` exit 2: no `--context`, a missing, empty or non-regular file, an invalid `--name`, a
  `--sandboxes` that is not a whole number of at least 1, a `--mount` other than `read-only` or
  `writable`, or `--mount` without `--sandboxes`; all before any request.
- `create` exit 1 for a refusal, including a file larger than the grant's `maxBytes` or an upload
  URL that is neither HTTPS nor loopback HTTP; a workload created before the failure is deleted.
- `create --sandboxes`: activation answers `provisioning` while the workload's own sandboxes start;
  `create` polls `GET /workloads/{id}` every 2 s for up to 5 minutes. On `seed_bundle_missing` (the
  provisioner lost the bundle) it activates once more. Any other recorded `error`, the same error
  again, or the timeout exits 1 and deletes the workload.
- `get`/`delete` exit 2 for an invalid id, exit 1 for `404 workload_not_found` or another refusal.
- `delete` on a workload that is already deleted exits 0: the workload is gone, which is what was
  asked for, so a cleanup script can delete every id it knows without telling "already done" from a
  real failure. Only `404
workload_already_deleted` is treated this way — `workload_not_found` still exits 1, because there
  the id may simply be wrong.
- `--json`:
  - `create` → `{"workloadId","status","contextType","revision","files","bytes"}`, plus
    `"sandboxes":{"count","tier","ready"}` and `"mount"` for a workload with sandboxes of its own.
  - `get` → `{"workloadId","status","contextType","workspace","revision","sandboxes"}` (`null` when
    unset; `workspace.mount` on a mounted workload), plus `"error"` while provisioning has failed.
    The table adds `SANDBOXES` (`ready/count`) and `MOUNT` columns.
  - `delete` → `{"workloadId","status":"deleted"}`, plus `"alreadyDeleted":true` when the workload
    was deleted before this call (absent otherwise, so the document reads the same either way).

### `bundles list`

Answers "which config bundles do I own?", so a digest lost between `promote` returning and whatever
stored it is recoverable instead of holding your byte budget until it expires.

- Only your own bundles. Another subject's is indistinguishable from one that does not exist, and an
  admin sees their own listing like anyone else — this is not an audit command.
- Takes no `DIGEST` (exit 2 if given): finding one is the point.
- Newest first, by when it was promoted. A bundle from before the control plane recorded that time
  prints `-` and sorts last.
- Columns `DIGEST BYTES PROMOTED (UTC) EXPIRES (UTC)`. The digest is printed in full because
  `bundles delete` takes exactly that string.
- `BYTES` is what the bundle is **charged**, not the size of your directory: the compressed upload,
  or a 4 KiB minimum if it is smaller.
- `EXPIRES` moves: each session that uses a bundle extends its 30-day life. `PROMOTED` does not.
- With no bundles, stdout stays empty — the message goes to stderr — so `| wc -l` answers 0.
  `--json` prints `{"bundles":[]}`.
- One unpaged response. No cursor: the index is ordered by expiry, which a concurrent use can move,
  so a cursor could skip or repeat a bundle. Your 16 MiB subject budget bounds the count.
- A bundle promoted by the harness's own `promote` tool writes storage directly and keeps no budget
  entry, so it does not appear here (the same population only an admin can delete).
- A charge whose stored bytes were already reaped is still listed: that charge is exactly what you
  need `bundles delete` for.
- `--json` → `{"bundles":[{"digest","bytes","promotedAt","expiresAt"}]}`, epoch milliseconds,
  `promotedAt` `null` when unrecorded. Exit 1 if the control plane refuses, 2 if not logged in.

### `promote` exit codes

| Code | Cause                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------- |
| `0`  | Success, or a dry run                                                                              |
| `1`  | No `.claude/skills` or `.claude/commands` under `DIR`; nothing to promote; bundle too large; other |
| `2`  | Wrong argument count; not logged in (not checked with `--dry-run`); preflight errors               |
| `3`  | A structural credential match; nothing was uploaded                                                |

`--json` prints the whole result: `{digest, configRoot, skills, dropped, prompts, report, warnings, uploaded}`,
plus `dryRun: true` for a dry run.
`~` is expanded in `DIR`.

### `doctor`

| #   | Check                             | Calls                                      |
| --- | --------------------------------- | ------------------------------------------ |
| 1   | Control plane reachable           | `GET /healthz`                             |
| 2   | Control plane ready               | `GET /readyz`                              |
| 3   | Logged in                         | `GET /v1/me`                               |
| 4   | Inference credential present      | `GET /v1/credentials`                      |
| 5   | Harness located                   | `GET /v1/discovery`, or the local override |
| 6   | Harness reachable                 | The harness `GET /health`                  |
| 7   | Harness trusts this control plane | See below                                  |

Check 7 is not read-only: it creates a scratch session, probes the harness with a mismatched session
id, and deletes the session. `--json` is an array of `{id,name,status,fix?,detail?}`.

## Environment and files

| Name                    | Use                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `XDG_CONFIG_HOME`       | Default `~/.config`. Holds `mocactl/config.json` and `auth.json` (tokens, mode 0600) |
| `XDG_STATE_HOME`        | Default `~/.local/state`. Holds `mocactl/transcripts/` and `mocactl/exports/`        |
| `MOCACTL_PROFILE`       | A second login on this machine; same as `--profile NAME` (see below)                 |
| `MOCACTL_DEBUG`         | `http` logs each HTTP request's method, URL, status and duration to stderr           |
| `NO_COLOR`              | Any non-empty value turns colour off                                                 |
| `VISUAL`, then `EDITOR` | External editor for `/editor` and `/export`; `vi` if neither is set                  |

`MOCACTL_DEBUG` is a comma-separated list of categories; `http` is the only one. Any other value
(`1`, `true`) prints a warning and turns nothing on. With `http`:

- **Each line** shows the method, the URL and the status or error. Its duration runs until the
  answer's headers arrive. A streamed answer gets a second line when it ends, timed to its last
  byte.
- **No secrets.** The URL keeps its query, but a value that looks secret (under a key such as
  `code` or `token`, or shaped like a token) is printed as `REDACTED`. No header or body is ever
  printed.
- **`[try N]`** ends a call made again within one command: a retry (the one after a token refresh
  included) or a poll, as its Nth attempt. The count is per run, so a script that runs the same
  command twice sees it start again at 1.
- **Every command** prints the lines, `login` and `auth token` too (unlike `run --record`, which
  keeps redacted bodies). The exception is `mocactl harness`: its interactive UI draws on stderr,
  so it says the variable is off there and prints no line.
- **stdout is unchanged**, `--json` included.

### Profiles

`auth.json` holds one login, so a second `mocactl login` replaces the first. `--profile NAME` (or
`MOCACTL_PROFILE=NAME`) moves the whole set of files under `mocactl/profiles/NAME/`: its own
`config.json`, `auth.json`, `sbx-auth.json`, transcripts and exports. The default profile — no flag,
an empty value, or `NAME=default` — stays exactly where it has always been, so existing logins are
untouched.

```bash
# The URL on the first login only: a new profile has no config.json yet.
mocactl --profile alice login --control-plane-url http://cp.example:8090
mocactl --profile alice doctor    # check 3 names the subject and the profile
MOCACTL_PROFILE=alice mocactl sbx list
```

A new profile starts with no `config.json`, so its **first** login needs the control-plane URL —
`mocactl --profile alice login --control-plane-url http://cp.example:8090`, or
`SH_CONTROL_PLANE_URL` in the environment. Without it that first command stops with
`missing control-plane URL` even when the default profile has a URL saved: each profile reads only
its own config. Afterwards the URL is in the profile's `config.json` like any other.

A name must be a single path segment of ASCII letters, digits, `.`, `-` and `_`, starting with a
letter or digit; anything else exits 2 rather than falling back to the default profile. Names are
lower-cased and lose any trailing dot, because the filesystem does the same: macOS and Windows
resolve directories case-insensitively and Windows ignores a trailing dot, so `Alice`, `alice` and
`alice.` are one profile rather than three. Inside `mocactl sbx`, use the environment variable: there
`--profile` names a template's [policy profile](../../sandbox/reference/cli-sbx.md).

`config.json` keys: `controlPlaneUrl`, `harnessUrl`, `theme` (`system` or `dark`), `details`,
`thinking`, `reducedMotion`, `bell`, `keybinds` (command id to chord), `presets`, `lastUsed`. A field of
the wrong type falls back to its default with a warning on stderr; unknown keys are preserved.

## Interactive slash commands and keys

The leader key is `ctrl+x`, followed by a letter. Override a binding in `config.json` under `keybinds`
using the command id.

| Command id          | Slash                              | Default key           |
| ------------------- | ---------------------------------- | --------------------- |
| `session.list`      | `/sessions`, `/resume`             | `ctrl+x l`            |
| `session.new`       | `/new`                             | `ctrl+x n`            |
| `session.promote`   | `/promote DIR`, `/promote --clear` | none                  |
| `session.rename`    | `/rename <title>`                  | `ctrl+x r`            |
| `session.model`     | `/model [id\|default]`             | `ctrl+x m`            |
| `credentials`       | `/credentials`                     | `ctrl+x k`            |
| `view.details`      | `/details`                         | `ctrl+x d`            |
| `view.thinking`     | `/thinking`                        | `ctrl+x t`            |
| `reply.copy`        | `/copy`                            | `ctrl+x y`            |
| `transcript.export` | `/export`                          | `ctrl+x x`            |
| `input.editor`      | `/editor`                          | `ctrl+x e`            |
| `view.theme`        | `/theme`                           | none                  |
| `doctor`            | `/doctor`                          | none                  |
| `help`              | `/help`                            | `?` on an empty input |
| `palette`           | none                               | `ctrl+p`              |
| `quit`              | `/quit`, `/exit`, `/q`             | `ctrl+x q`            |

`Esc` cancels the running turn (twice within a second also clears the queue); `Enter` sends;
`alt+enter` or `shift+enter` adds a newline; `ctrl+c` quits, asking first if a detachable turn would be
left behind. `/promote DIR` uploads the bundle and attaches it to the next session you create.
