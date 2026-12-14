---
sidebar_position: 8
title: Diagnose a user's issue
description: How a Moca Sandbox operator gathers one bundle for a sandbox — the user's call record, the egress log, and the control plane's, relay's and KVM host's lines for that window.
---

# Diagnose a user's issue

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Limits operators must know](runbook.md#9-limits-operators-must-know).

When a user reports a problem, gather one bundle for the sandbox: what the user's client sent and
got back, what the sandbox reached, and what the control plane, the relay and the KVM host logged
for that sandbox in that window. The `jq` filters run on your machine (`status.sh` needs `jq` too).
The host's commands run over ssh, as in [Status](runbook.md#8-status-and-the-audit-lines).

Tested on a running deployment at v0.12.0, 2026-12-09: the cluster and host queries below.

## Which sandbox, whose, and when

Get the sandbox id from the user (`mocactl sbx list`, or `.sbx/sandbox.json` in their repository).
Then, as an admin:

```bash
SBX=sbx-…                   # the sandbox id
mocactl sbx list --all --include-deleted --json | jq --arg id "$SBX" '.[] | select(.id == $id)
  | {id, owner, template, state, created: (.createdAt | todate),
     ended: (if .terminatedAt then (.terminatedAt | todate) else null end)}'
SUB=github:…                # its owner
FROM='2026-11-17 10:00:00'  # the window, UTC
TO='2026-11-17 11:00:00'
NS=<namespace>
```

`createdAt` and `terminatedAt` are epoch seconds. The KVM host logs the sandbox under its workspace
key, which is the sandbox id itself, and its worker under the template's worker id, `wrk` in the
relay's lines below.

## 1. The user's own record

Ask the user to rerun what failed with `--record issue.ndjson` on the command, and to send you the
file:

```bash
mocactl sbx up --record issue.ndjson        # or the command that failed: run, push, pull, …
mocactl run "prompt" --record issue.ndjson  # a Moca Harness session's calls
```

- **Where the flag goes.** After `sbx <command>` or `run`: `mocactl --record F sbx …` is refused
  (exit 2). Every `mocactl sbx` command that calls the API takes it, except `token`, `login`,
  `logout` and `credentials`, which refuse it because it would record a secret.
- **What it records.** One JSON line per HTTP attempt, the login's refresh included: the command,
  an invocation id, `seq` and `try` (a retry of the same call), the method and path (never the base
  URL or host), the status or the transport error's name, both bodies, their times (`requestAt`,
  `answerAt`, UTC) and any `retryAfter`. A streamed answer gets its line when the headers arrive,
  and a `stream_end` line with its bytes, sha256 and frame count, never its contents.
- **What it hides.** Token-named fields, gate records and credential values, and any string that
  looks like a JWT or a refresh token, are kept only as their sha256. Exec endpoints and CAs, a
  proxy's `dial_addr`, a build log and any absolute URL are kept only as their length. Under `run`,
  the prompt, the reply, the patch and other free text are kept only as their length too.
- **The file** is created 0600 and opened for appending. An existing file readable or writable by
  anyone but its owner is refused (exit 2).
- **It has no Exec in it.** Commands go to the relay over gRPC, which is not recorded. For
  `sbx run` or an agent's commands, the record shows the token mints and the control-plane calls
  around them; the relay's lines (step 3) show the Execs.

## 2. The egress log

For a template with egress, as an admin (the route answers the owner or an admin):

```bash
mocactl sbx egress "$SBX" --ndjson > egress.ndjson
mocactl sbx egress "$SBX" --verify
```

They are two runs: `egress` takes `--ndjson` or `--verify`, not both.

- `--ndjson` prints the log as the control plane stores it, one event per line (host, method, path,
  status, bytes up and down, decision, credential name).
- `--verify` reads the log again and checks its sha256 and line count against the control plane's
  summary. It prints `verified: N events, sha256:…` (with `INCOMPLETE: N dropped` when the log lost
  events, and `sealed` or `open (not sealed yet)`), or `NOT verified: …` and exits 1.

Until the log is sealed, it can still gain events, so take your copy after that
([Egress records](guest-egress.md#egress-records)). It is sealed at the host janitor's first sweep
at least 600 s after the sandbox ends, not at the 600 s themselves, so `--verify` can read
`open (not sealed yet)` well past them. With no host janitor running (the host stopped), it stays
open until one runs.

## 3. The control plane's, the relay's and the host's lines

**The control plane** writes one `"event":"audit"` JSON line per decision to stdout, with
`subject`, `decision` and, for a sandbox, `sandboxId` (`sandbox_created`, `sandbox_deleted`,
`sandbox_dismissed`, `sandbox_mode_changed`, `sandbox_create_rolled_back`, among others). Those
lines carry no time of their own, so read them with `--timestamps`:

```bash
kubectl logs deployment/moca-control-plane -c control-plane -n "$NS" \
  --since-time="${FROM/ /T}Z" --timestamps |
  grep -F '"event":"audit"' |
  jq -cR --arg sbx "$SBX" --arg sub "$SUB" --arg to "${TO/ /T}Z" '
    capture("^(?<t>[^ ]+) (?<l>.*)$") | .t as $t | select($t <= $to)
    | .l | fromjson? | objects | select(.sandboxId == $sbx or .subject == $sub) | {t: $t} + .'
```

**The relay** writes the `"audit":"sandbox_exec"` line per Exec
([Status and the audit lines](runbook.md#8-status-and-the-audit-lines)), and `sandbox_abort`,
`sandbox_release`, `sandbox_lease_control` and `sandbox_workspace_release` lines (the last is a
client's `Release` of its workspace at its end). Each has its own `ts`, and `sub` and `sbx` when the
token verified. A `sandbox_exec` line also carries `wid`, the id the worker logs the Exec under
(its `req=`), so it joins the worker's journal exactly; `call_id`, a client's `x-moca-call-id` when
valid; and, on Moca Harness's own Execs, `caller: "harness"`.

```bash
kubectl logs deployment/sandbox-relay -c sandbox-relay -n "$NS" --since-time="${FROM/ /T}Z" |
  grep -F '"audit":"sandbox_' |
  jq -cR --arg sbx "$SBX" --arg sub "$SUB" --arg to "${TO/ /T}Z" '
    fromjson? | objects | select(.ts <= $to and (.sbx == $sbx or .sub == $sub))'
```

A refusal of a token that did not verify names no `sub` or `sbx`: look for it by the worker and the
time, `select(.wrk == "<wrk>" and .outcome == "refused")`. Both Deployments run one replica, so
`deployment/…` reads the one pod. Add `--previous` for the container before its last restart;
anything older is gone (see [What is kept](#what-is-not-stored-and-what-is-kept)). On OpenShift,
`oc logs` takes the same flags.

**The Redis audit stream.** The control plane also writes each decision to the Redis stream
`sh:cp:audit`, with a `ts` in epoch ms:

```bash
ms() { jq -nr --arg t "$1" '$t | strptime("%Y-%m-%d %H:%M:%S") | mktime * 1000'; }
kubectl -n "$NS" exec redis-0 -c redis -- \
  redis-cli XRANGE sh:cp:audit "$(ms "$FROM")" "$(ms "$TO")" |
  awk -v k=" $SBX " '/^[0-9]+-[0-9]+$/ { if (index(r " ", k)) print r; r = $0; next }
    { r = r " " $0 } END { if (index(r " ", k)) print r }'
```

Each line printed is one entry: its id, then its fields and values. The filter matches a whole
value (spaces on both sides), so `github:1` does not also match `github:12`. Use `-v k=" $SUB "`
for the user's other decisions (logins and refreshes among them).

**The worker**, on the KVM host, writes plain text. Lines about one sandbox name its workspace key,
as `workspace_key="sbx-…"` or `for "sbx-…"`. Lines about the pool itself (its cgroups, an orphan
sweep) name no sandbox, so read the worker's whole window too:

```bash
ssh <host> "sudo journalctl -u sbx-worker@<wrk>.service --since '$FROM UTC' --until '$TO UTC' \
  -o short-iso-precise --no-pager" | grep -F "$SBX"
ssh <host> "sudo journalctl -u sbx-worker@<wrk>.service --since '$FROM UTC' --until '$TO UTC' \
  -o short-iso-precise --no-pager" > worker.log
```

**The janitor and the egress proxy.** The janitor's JSON lines
([The janitor](runbook.md#7-the-janitor)) name the workspace as `wsk`. `moca-egress` writes one
JSON event per connection, with the workspace key as `sid`: this is the host's own copy of what
step 2 serves, with `vm_id` and `dial_addr` besides.

```bash
ssh <host> "sudo journalctl -u sbx-janitor.service --since '$FROM UTC' --until '$TO UTC' -o cat \
  --no-pager" | jq -cR --arg k "$SBX" 'fromjson? | objects | select(.wsk == $k)'
ssh <host> "sudo journalctl -u moca-egress.service --since '$FROM UTC' --until '$TO UTC' -o json \
  --all --no-pager" | jq -c --arg k "$SBX" '.MESSAGE | strings | (try fromjson catch null)
  | objects | select(.via == "moca-egress" and .sid == $k)'
```

A janitor run's `summary` line has its own `ts`; the lines before it in the same run do not.

## 4. How loaded the host was

[The host sampler](host-tuning.md#the-host-sampler) writes one JSON line every 15 s. Take the
window's samples, from a little before `FROM`, so the first counter difference covers it:

```bash
ssh <host> "sudo journalctl -u sbx-sampler.service --since '$FROM UTC' --until '$TO UTC' -o cat \
  --no-pager" > samples.ndjson
jq -c 'select(.sampler == "sample") | {ts, load1: .load.avg1, mem_avail_kb: .mem_kb.available,
  psi_mem_full10: .psi.memory.full_avg10, psi_io_some10: .psi.io.some_avg10, errors,
  workers: [.workers[] | {wrk, vms, committed: .stats.committedBytes, budget_mb, reserve_mb}]}' samples.ndjson
jq -c 'select(.sampler != "sample")' samples.ndjson   # the fields it could not read, and when
```

The worker's `wrk` is the relay's (step 3). `sudo <checkout>/deploy/sbx/status.sh --host` adds a
view of now: the units' states, the janitor's last run and one sample.

## 5. Whether the guest itself died

When an Exec or a resume fails, the worker logs the VM's guest console: the last 4 KiB of its
serial port, which is where a kernel panic and a guest-agent fatal go (`vmpool: console`). It is one
line per failure, with the sandbox's workspace key, the VM and the failing step (`reason=run`,
`lease_run` or `resume`). The tail is quoted, so the guest's own newlines cannot split it.

Nothing is logged when the console is silent, which it is for a healthy restored guest: it does not
boot, and command output travels over vsock, not the serial port. So a line here means the guest
was in trouble, and no line means it was not: a failed command with no console line failed
somewhere else.

```bash
ssh <host> "sudo journalctl -u sbx-worker@<wrk>.service --since '$FROM UTC' --until '$TO UTC' \
  -o short-iso-precise --no-pager" | grep -F 'vmpool: console' | grep -F "$SBX"
```

The console carries no command text or output (the serial port cannot see them), but it does carry
whatever the guest printed. Treat a tail as user data when you attach it to a ticket.

## What is not stored, and what is kept

No command text and no output is stored anywhere on the server side. The relay's audit line has
neither, unless the relay runs with `SH_SANDBOX_AUDIT_COMMANDS=1`, the debug flag that adds each
command's first 200 bytes as `cmd` ([Status](runbook.md#8-status-and-the-audit-lines)). The egress
log is the network's shape only, with paths but no bodies. The user's `--record` file is the only
trace of what was sent, and only of the HTTP calls.

What is kept, and for how long:

- **Control-plane and relay stdout:** the pod's current log, and with `--previous` the one before
  its last restart. Nothing else keeps them.
- **`sh:cp:audit`:** in Redis, trimmed to about 1,000,000 entries on each write (`AUDIT_MAXLEN`).
  Refusals of a refresh token nobody issued go to `sh:cp:audit:anon` instead, about 100,000. Redis
  has `maxmemory 200mb` ([Upgrading](runbook.md#2-upgrading)) for everything it holds.
- **Egress logs:** at most 10,000 events or 4 MiB per sandbox, 64 MiB for all, kept as long as the
  sandbox's record (`SBX_RETENTION_DAYS`, default 14).
- **Host journald:** the host's own journald settings; `install-host.sh` sets none. The host
  sampler adds about 1 KB per sample with a few workers, about 6-8 MB a day at the default 15 s.
