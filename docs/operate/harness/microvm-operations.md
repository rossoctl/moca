---
sidebar_position: 12
title: Operate the microVM tier
description: Mix container and microVM sandboxes, size the memory budget, add session templates, control guest egress and read the microVM worker's logs.
---

# Operate the microVM tier

> **Preview.** The microVM tier is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [Limits](microvm-tier.md#limits).

Use this page after you have installed the [microVM tier](microvm-tier.md) on a single-VM host. It
covers running both sandbox tiers on one host, sizing the memory budget, session templates, guest
egress, workspace lifetime, the worker's logs and the automated check.

## Container sandboxes and microVMs on one host

A host can run the container sandboxes and the microVM worker together. Each session runs in one
tier for its whole life: the one it was created in (`mocactl run --new --option sandboxTier=microvm`,
or the New Session form), else the default, `container`. To change the default, pass
`SH_SANDBOX_DEFAULT_TIER=microvm` to the `setup-microvm.sh` run.

`setup-microvm.sh` makes such a host tiered on its own. It writes `microvm-tiers.env` and drop-ins
that load it into `sh-supervisor` and `sh-control-plane`, then `try-restart`s both. A host with only
the microVM worker stays untiered.

A session also returns to the sandbox that served its previous turn. If that sandbox is briefly gone
(a relay restart, say), turns answer 503 and the client retries. If it stays gone past
`SH_SANDBOX_AFFINITY_GRACE_SECONDS` (60 s), the session moves to another sandbox of its tier, on a
fresh workspace, and the turn says so (`workspace reset: …`).

**Every worker on a tiered host must advertise its tier.** A worker that advertises none (an older
image) is excluded, with a log line naming it. Before it writes anything, `setup-microvm.sh` checks
that each **running** `sh-sandbox-*` container's record in Redis carries `moca.dev/tier=container`.
It refuses:

- a container whose record has no tier, or another tier;
- a container that is running but not attached, whose tier it cannot read;
- a host where Redis cannot be reached.

A **stopped** container has no record to read. The run warns, naming it, and goes on, so make sure
that container runs a current image. To move the containers to the current image, re-run
`setup-vm.sh` (it pulls `SANDBOX_IMAGE` and recreates them), then `setup-microvm.sh`:

```bash
cd /opt/serverless-harness && sudo ./deploy/vm/setup-vm.sh     # pulls the image, --replace recreates them
sudo deploy/microvm/setup-microvm.sh                           # checks the tiers, then tiers
```

A container counts while it **exists**, running or stopped: `setup-vm.sh` runs them with
`--restart=always`, and `podman-restart.service` brings a stopped one back at boot. Re-run
`setup-microvm.sh` after you add or remove container sandboxes, so the host's tiers follow.

`SH_SANDBOX_DEFAULT_TIER` is sticky. A re-run without it keeps the value in `microvm-tiers.env`, and
`SH_SANDBOX_DEFAULT_TIER=` (set, empty) clears it back to `container`. A bad value, given or stored,
is refused before anything is written. Going microVM-only removes the file and the stored default
with it; the run names a dropped default other than `container`. A default given on a host that ends
up untiered (microVM-only, or `--remote`) is not recorded, and the run says so.

**To run microVMs only:**

```bash
sudo podman rm -f $(sudo podman ps -a --format '{{.Names}}' --filter 'name=^sh-sandbox-')
cd /opt/serverless-harness && sudo SH_SANDBOX_COUNT=0 ./deploy/vm/setup-vm.sh
sudo deploy/microvm/setup-microvm.sh   # removes the tier files, try-restarts both units
```

The second command matters. Without `SH_SANDBOX_COUNT=0`, a later `setup-vm.sh` re-run starts the
containers again, and the host is mixed once more. Removing the containers is the only way: a
stopped one still counts.

On a host installed without the control plane, that `setup-vm.sh` re-run also installs it. It
generates the control plane's keypair and writes `SH_REQUIRE_AUTH=true` to `supervisor.env`, which
closes the unauthenticated `/turn` that [Run a turn](microvm-tier.md#run-a-turn) uses.

**To go back to containers only:**

```bash
sudo systemctl disable --now microvm-worker.service
sudo podman exec sh-redis redis-cli HDEL sh:sandbox:records moca_microvm_0
cd /opt/serverless-harness && sudo ./deploy/vm/setup-vm.sh   # default SH_SANDBOX_COUNT=2
```

A host that was tiered also needs the tier files removed, as in
[Uninstall](microvm-tier.md#uninstall): with the microVM worker gone, a session created in the
`microvm` tier has no sandbox to run in.

## Size the memory budget

Size the budget for **recently active sessions**, not for concurrent commands.

`MICROVM_MAX_COMMITTED_MB` bounds the memory of the VMs resident at once. What makes a VM resident is
a distinct session (`workspace_key`), not a command in flight. One command leaves `1 + D` VMs behind
it: the one it ran on, plus `D` standbys warmed for the session's next command (`D` is
`SH_STANDBY_DEPTH`, default 2).

After **90 seconds** with no command for a session (`StandbyIdle`), the worker drops its standbys and
parks it, and a parked session holds no VMs. So the budget is used by sessions active in about the
last two minutes, not by sessions that are merely open. A session idle for an hour holds no memory;
it still holds its workspace on disk, until `SH_WORKSPACE_IDLE`.

Divide the budget, net of the reserve, by what each recently active session holds:

```
recently active sessions ≈ (MICROVM_MAX_COMMITTED_MB - SH_MEMORY_RESERVE_MB)
                           / ((guest MiB + 32) × (1 + D))
```

The `+ 32` is the per-VM cost outside guest RAM: the VMM process and its sidecars. It is a constant,
not a setting. For example, with a budget of `8192` MiB, `SH_MEMORY_RESERVE_MB=4096`, a 256 MiB
guest and `D=2`, that is (8192 − 4096) / 864 ≈ **4–5 sessions**, about 14 VMs. Note the reserve: here
it is half the budget, so narrowing the gap between the two quickly cuts capacity.

At the ceiling, the worker first drops the least recently used **idle standby** VM and retries. If
every resident VM belongs to a session with live work, it refuses the command rather than
overcommit. The caller gets **HTTP 503 with `Retry-After`** and code `sandbox_unavailable`. The same
prompt can be retried, and because the ceiling clears on the 90-second sweep, a retry a minute later
usually succeeds.

To raise the ceiling:

| Symptom                                     | Setting                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| 503s with few sessions active               | raise `MICROVM_MAX_COMMITTED_MB`, or lower `SH_MEMORY_RESERVE_MB`             |
| 503s under a burst of short, parallel turns | lower `SH_STANDBY_DEPTH` from `2` — fewer warm VMs per session, colder starts |

`SH_WORKSPACE_IDLE` does not help. It governs the workspace on disk, and the sessions it reclaims
already hold no VMs. Lowering it frees no memory and only deletes idle workspaces sooner.

For more commands in flight on one worker, you can also set `WORKER_MAX_CONCURRENT` in
`microvm-worker.env`.

## Session templates

A session can name a **sandbox template** (`mocactl run --option sandboxTemplate=ID`). A templated
worker is a **second** microVM worker beside the main one. The main worker stays untemplated, for
sessions that name no template and for runs (`/runs`).

1. Build the template's snapshot from its image with `build-rootfs.sh` and `build-snapshot.sh`
   ([Build the golden snapshot](microvm-tier.md#build-the-golden-snapshot)), into a directory of
   its own, such as `/srv/snapshots/<snapshot>`. Any directory holding its `manifest.json` will do.
2. Install the worker, after the main install:

   ```bash
   sudo deploy/microvm/setup-microvm.sh --template <id> --snapshot /srv/snapshots/<snapshot>
   ```

   It installs the template unit `microvm-worker@.service` and runs instance `tpl_<id>` (dashes as
   underscores) **in its own slice**, so neither worker's start-up sweep can kill the other's VMs.
   It gets its own relay token (a separate env file, loaded into `sh-relay` by its own drop-in), its
   own workspace and jail roots (`<snapshot dir>/.tpl/t<12 hex of the worker id's sha256>`, on the
   snapshot's filesystem, since the worker hardlinks between them; `MICROVM_TPL_SRV` picks another
   directory there), `SANDBOX_TEMPLATE=<id>`, and the snapshot's guest RAM from its manifest. The
   budget defaults to one session's worth, `(guest + 32) × 3 + 1024` MiB; `--budget-mb N` raises it.
   It restarts `sh-relay` once to load the token, never the main worker, and waits until the new
   worker attaches. A re-run changes nothing and keeps the token, the budget and the egress setting.
   - **No network** unless `--egress`. `--egress` is refused while another worker on the host uses
     `moca-egress`, the main one included: `moca-egress` keys VM listeners by id (`vm-1`, …), which
     every worker reuses, so two workers with egress on would cut each other's guests off.
   - **A new snapshot is a new template worker** (another id). Re-running with another `--snapshot`
     is refused, so a live session's image never changes under it.
   - The jail path must stay short enough for the VMs' API socket (a Unix socket path, at most 107
     bytes). The short key keeps it short enough under a snapshot directory of up to about 40
     characters; a longer one is refused before anything is written.
   - Each templated worker's budget adds to the main worker's, and nothing checks their sum against
     the host's memory. Size them together.

3. Declare it to the control plane: set `SH_SANDBOX_TEMPLATES` in `control-plane.env` to a JSON list
   of `{id, worker, description, tools, seed?}`, then restart `sh-control-plane`.

From then on that worker serves only sessions of that template: **a session with no template never
lands on it.** The template's `seed`, if any, runs once in each new session's workspace before the
agent's first command.

To remove it, run `sudo deploy/microvm/setup-microvm.sh --uninstall-template <id>`. That stops the
worker and its slice (ending any VM still alive) and removes exactly what `--template` wrote (the
template unit and its parent slice go with the last templated worker). It keeps workspace data.
`--template` needs a local single-VM install; `--remote` hosts are refused.

## Guest egress

`setup-microvm.sh` installs and starts `moca-egress` before the worker. The path out of a guest is
`127.0.0.1:3128` in the guest → vsock port 1025 → `<jail>/run/v.sock_1025` → `moca-egress`. The proxy
allows only the hosts on its allowlist and refuses everything else with a named error, never a
timeout. The worker registers each VM's listener over `/run/moca-egress/control.sock`. While
`moca-egress` is down, restores fail closed. The VM has no network device, so the proxy is the only
way out.

- **Allowlist.** `MOCA_EGRESS_ALLOW` in `/etc/serverless-harness/moca-egress.env`, seeded with
  `api.github.com,github.com,codeload.github.com,objects.githubusercontent.com` (or from
  `MOCA_EGRESS_ALLOW` in the installer's environment, on the first write only). A re-run never
  overwrites the file. To change it, edit the file, then run `systemctl restart moca-egress`. The
  restart cuts open tunnels (the guest must retry). The worker notices the restart and re-registers
  every live VM within seconds; a guest that connects in that gap waits and is served once its VM is
  re-registered.
- **Allow everything (trusted research hosts only).** A bare `MOCA_EGRESS_ALLOW=*` (nothing else on
  the line) permits every destination, private and local addresses included. Only cloud metadata
  endpoints, link-local and multicast stay refused. That includes the host's own loopback
  (`127.0.0.0/8`, `::1`) and interface addresses: a guest can reach every service listening on the
  host. Do not use it on a host that runs anything else, or where loopback services trust the local
  network.
- **Audit.** One JSON line per request (host, method, path without query, status, `bytes_up`,
  `bytes_down`, `dial_addr`, decision) in `journalctl -u moca-egress`.
- **No credentials.** The guest's `GH_TOKEN` is the placeholder `moca-placeholder`, and nothing
  swaps it. So tools that send `GH_TOKEN` or `GITHUB_TOKEN` to GitHub (`gh`,
  `curl -H "Authorization: ..."`) get `401`, even on endpoints that work anonymously. `git` is
  unaffected: its credential helper answers only a challenge. There is no TLS interception by
  default and no escape hatch for certificate pinning. `moca-egress` refuses to start under
  `MOCA_TENANCY=multi`.
- **Interception CA (`--egress-ca`).** `build-snapshot.sh --egress-ca PATH` bakes the KVM host's
  interception CA into the snapshot's trust store. Give it the public certificate only: a file with
  any `PRIVATE KEY` block, or one `openssl x509` cannot parse, is refused before anything is staged.
  It uses the rootfs's own `update-ca-certificates` (Debian, Ubuntu, Alpine) or `update-ca-trust`
  (RHEL family), and fails if the rootfs has neither. Init then exports `NODE_EXTRA_CA_CERTS`,
  `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE`. `manifest.json` gains `egress_ca_sha256`, the SHA-256 of
  the CA in DER form (`openssl x509 -outform DER | sha256sum`, prefixed `sha256:`), inside the
  version-2 `hash`; a worker too old for version 2 refuses the snapshot, so upgrade workers first.
  Without the flag, the rootfs and the manifest are unchanged.
- **Old snapshots.** A snapshot with no guest egress listener needs a rebuild with
  `build-snapshot.sh` for egress to work.
- **Cloud Hypervisor.** Egress is Firecracker-only. The worker refuses to start on
  `SH_VMM=cloud-hypervisor` with `MOCA_EGRESS_CONTROL_SOCK` set. On such a host, clear it with a unit
  drop-in (`[Service]` then `Environment=MOCA_EGRESS_CONTROL_SOCK=`).

**If `moca-egress` is down when the worker starts,** the worker's startup probe fails, and systemd
retries the worker only within its start limit (5 starts per 300 s). A `moca-egress` that keeps
exiting (for example, on a bad `moca-egress.env`) reaches `failed` too, after 5 starts in 120 s.
`setup-microvm.sh` waits for the control socket and fails naming `journalctl -u moca-egress` if it
never appears. After you fix the cause, re-run `setup-microvm.sh`, or by hand:

```bash
sudo systemctl restart moca-egress
sudo systemctl reset-failed microvm-worker
sudo systemctl start microvm-worker
```

## Workspace lifetime

The worker deletes a session's workspace once it has been idle for `SH_WORKSPACE_IDLE` (a Go
duration). The worker's own default is 30 minutes, too short for a session waiting on a person, so
the installer writes `8h`. The worker refuses a value at or below `StandbyIdle` (90 s). A client can
also free a workspace early by sending `Release` for its session.

**The next turn reports the reset.** Moca leaves a marker file, `.moca-session`, in each session's
workspace. A turn that finds the marker gone reports a workspace reset (`workspace reset: …`) and
starts in an empty workspace. A session that deletes the marker itself is also reported as reset.

**After a restart,** the worker has no record of the previous process's workspaces. So at startup,
before it serves anything, it frees what the previous process left under `SH_WORKSPACE_ROOT`: every
`.reclaiming-*` tombstone, and every workspace directory whose newest mtime (the directory's or its
`workspace.img`'s) is older than `SH_WORKSPACE_IDLE`. A younger one is kept, because its session may
be between turns. Entries no session can name (`.lease-state`, `_probe`) are left alone, and a
symlink is removed as the link, never its target. The worker logs a count when it frees anything.
(The container tier removes only tombstones at startup, because its root is also the shared
workspace.)

**Disk is not admission-controlled; only VM memory is.** The idle timer is the only thing that stops
workspaces from filling `SH_WORKSPACE_ROOT`. Each workspace is a `workspace.img` of 2 GiB apparent
size, but its cost on disk is what was written: about 66 MiB after a short session. At `8h` and 23
GiB free, a host holds roughly 350 idle short sessions.

## Read the worker's journal

The worker logs one `vmpool: exec` line per command, always on. It names the session's workspace,
the client session that sent it (`session=`, the MCP server's session; `""` for an untagged
Exec), the kind, the VM that ran it, and the command's start (`start_ms`, epoch ms) and duration
(`dur_ms`), never the command itself. `start_ms` and `dur_ms` match the opt-in `exec-timing` line
(`SH_EXEC_TIMING=1`), which adds the phases and the VM's CPU.

```
vmpool: exec req=… workspace_key="<session id>" session="" kind=command vm=vm-5 cold="first-exec" exit=0 err=<nil> start_ms=… dur_ms=… guest_peak_kb=402688 priv_dirty_peak_kb=541696 priv_dirty_end_kb=539904 oom_kills=0 template="<template>" manifest="sha256:…"
vmpool: exec req=… workspace_key="<session id>" session="" kind=command vm=vm-6 cold="exhausted" exit=0 err=<nil> start_ms=… dur_ms=… guest_peak_kb=398112 priv_dirty_peak_kb=536064 priv_dirty_end_kb=535808 oom_kills=0 template="<template>" manifest="sha256:…"
```

The memory fields help you size a template:

- **`guest_peak_kb`** is what the guest needed while the command ran: the peak of its
  `MemTotal - MemAvailable`, in KiB. Set a template's **guest** size from it. `0` means "not
  measured" (an older guest agent, or an unreadable `/proc/meminfo`), not "used nothing".
- **`priv_dirty_peak_kb`** and **`priv_dirty_end_kb`** are the host's side: the `Private_Dirty` of
  the VM's Firecracker process, sampled once a second, at its peak and at the last reading. These
  pages are the host's real cost for the VM; RSS would also count shared, reclaimable pages. A guest
  that hands pages back through the balloon still costs the host what it touched, so set a
  template's **host** footprint from `priv_dirty_peak_kb`. `0` means "not measured" (a Cloud
  Hypervisor VM, or a VM built outside the launcher).
- **`oom_kills`** is how many processes the guest's OOM killer took during the command. A command
  killed for memory shows `oom_kills=1` or more beside its `exit=137`, or beside the error of a shell
  that died before answering. `-1` means "not measured" (an older guest agent); `0` means none.

For a lease VM, each figure is reported per command. The memory figures and `oom_kills` are also
reported on a failed command (a timeout, or a shell that died). A failed command whose stderr was
cut logs `session: req_id <n> dropped <bytes> bytes of stderr at the buffer cap; …`; the client
still gets an `error` event with no `truncated` field.

`template` and `manifest` name the build the worker serves: its `SANDBOX_TEMPLATE` (`""` when it
serves none) and its snapshot manifest's hash.

**`cold`** says why a command started a new VM, and is empty for a warm start: `first-exec` (a
workspace the worker has not seen, or one dropped after `WorkspaceIdle`), `parked` (its standbys
were dropped: after `StandbyIdle` with no command, or to free memory for an admission, which
`budgetEvictions` in `/stats` counts), `lease-ended` (its lease ended, and a leased
workspace keeps no standbys), or `exhausted` (no standby was ready: replenishment is behind the
command rate, or a lease failed to start).

**Lease ends.** A lease logs one `vmpool: lease end` line when it ends:

```
vmpool: lease end workspace_key="<session id>" vm=vm-9 mode=lease reason=idle age=31m2s idle=5m0s idle_timeout=5m0s charge_mib=152
```

- **`idle`** is how long the lease sat idle before it ended, from its last command's end, whatever
  the reason. It is `0s` when a command was running as the lease ended: its own command ending it,
  or a reset or mode change cancelling one.
- **`idle_timeout`** is the idle timeout that applied: the owner's request within the worker's floor
  and ceiling.
- **`charge_mib`** is what the lease was charged against the memory budget: its last memory sample
  with headroom, or the lease's start price before the first sample.
- After a worker restart, the line is rebuilt from the lease's state file, and these three fields
  are `-`.

**Lease hints.** With `SH_LEASE_HINTS=shadow` or `on`, a worker logs each hint and each change to
a session's record. In `shadow`, leases still end as they do with hints off:

```
vmpool: lease hint workspace_key="<session id>" session="<mcp session>" kind=turn_end seq=… agent="claude-code" session_kind="" conversation="" background_tasks=0 ends_with_question=false at_ms=… now_ms=… lease=true outcome=applied state=after_turn state_age_ms=0
vmpool: lease session workspace_key="<session id>" session="<mcp session>" event=keepalive_lost by=sweep agent="claude-code" session_kind="" state=waiting state_age_ms=… lease=true now_ms=…
```

- **`outcome`**: `applied`, `repeat` (already in that state), `stale` (`seq` not above the
  last), or why the hint was ignored.
- **`state`** and **`state_age_ms`**: the session's state and how long it has been in it, so
  `now_ms - state_age_ms` is when it entered it.
- **`lease`**: whether a lease was live. **`now_ms`**: the worker's clock, epoch ms.
- At most 120 such lines per workspace a minute; a `lease hint lines suppressed` line counts the
  rest.

With `SH_LEASE_HINTS=on`, a lease also ends `reason=turn_end_hint` once every session on it is past
its deadline: after its turn, `after_turn` seconds from the `turn-end`; waiting, at most `waiting`
seconds; in turn, `in_turn` seconds from its last command's end or `turn-start` (`SH_LEASE_TIMING`,
for example `after_turn:60,waiting:120`; format in the
[configuration reference](../../reference/configuration.md#microvm-worker-remote-workercmdmicrovm-worker)).
These hold the lease until its idle end: a session whose state's value is unset, one with no hint
yet (commands with no session included), one after its `session-end` until it is gone, and one after
its turn or waiting while a tracked process runs or its `background_tasks` is above 0. A lease with
a command no session record took never ends on hints. A session gone silent for
`SH_LEASE_KEEPALIVE_LOSS_S` holds nothing until its next keepalive, hint or command rejoins it (a
keepalive as unknown, a hint in its state, a command in turn if it has hinted, else unknown); the
relay coalesces keepalives past its session cap, so a live agent can be marked gone. With every
session gone, the lease ends as without hints. The end line lists each value as applied, unset as
`unset`, and each session's state and age:

```
vmpool: lease end workspace_key="<workspace key>" vm=vm-9 mode=lease reason=turn_end_hint age=4m10s idle=1m2s idle_timeout=5m0s charge_mib=152 timing=in_turn:unset,after_turn:60,waiting:unset sessions=["ms_1":after_turn/62s "ms_2":waiting/41s]
```

`""` is the session of commands with no session (an older client). `mocactl sbx get` shows the
same sessions and values, an unset one as `idle timeout`; `--json` adds each value's source
(`default`, or `lease_idle` for an unset one).

**Hint counts.** The relay and each worker that advertises hints log their hint totals since they
started: at most once a minute, only after a hint has arrived since the last line, and at a
graceful stop (the relay's drain, the worker's pool close) if one has. These lines are not capped.

```
lease hint counts: started_ms=… now_ms=… received_exec=3 received_lease_hint=12 forwarded=14 no_worker=1 no_capability=0 rate_limited=0 write_failed=0
vmpool: lease hint counts: started_ms=… now_ms=… applied=9 repeat=3 stale=0 unknown_kind=0 no_workspace=2 full=0 malformed=0 off=0
```

- **`started_ms`**: when the relay or the worker's pool started, epoch ms; a new value is a restart.
- The relay's two `received_` counts split by the caller's token scope and add up to `forwarded`
  plus the drop counts.
- On Kubernetes, a replaced relay pod's logs go with it: scoring needs a log collector.

**Per build, without reading every line.** A worker that runs with `SH_DIAG_STATS_ADDR` (see "The
host sampler" in the [Moca Sandbox runbook](../sandbox-service/runbook.md)) also reports these
figures over its own commands on `/stats`: `guestPeakMaxKB`, `guestPeakP95KB`,
`privDirtyPeakMaxKB`, `privDirtyPeakP95KB`, and `oomKills`. A worker serves exactly one build, so
these are that build's figures, and they reset when it restarts. Read each against its sample count
(`guestPeakSamples`, `privDirtySamples`, `oomKillSamples`): a p95 over three commands means much less
than one over thirty thousand, and `0` samples means not measured. A field that was never measured
is absent. The maxima are exact; the p95s are nearest-rank and rounded **up** to a 16 MiB bucket, so
a size set from one never comes out below what the build needed.

```bash
curl -sS http://127.0.0.1:9901/stats | jq '{guestPeakMaxKB, guestPeakP95KB, guestPeakSamples, privDirtyPeakMaxKB, privDirtyPeakP95KB, privDirtySamples, oomKills, oomKillSamples}'
```

**When the guest dies,** a failed command or resume adds one `vmpool: console` line with the last
4 KiB of the VM's serial console, which is where a kernel panic or a guest-agent fatal error goes. It
names the same `workspace_key`, the VM and the failing step (`reason=run`, `lease_run` or `resume`).
A healthy guest writes nothing to the console, so if this line is absent after a failure, the guest
was not the cause:

```
vmpool: console workspace_key="<session id>" vm=vm-7 reason=run tail="[ 512.004] Kernel panic - not syncing: … | CPU: 0 PID: 1"
```

## Automated check (no model needed)

`deploy/microvm/mock-anthropic.mjs` is a scripted model server on loopback. It returns fixed `bash`
commands and echoes their results into its final text. `p4-turn-smoke.sh` drives real turns through
the supervisor against it and checks:

- two turns of one session: write a file, then find it again;
- a second session, which must not see the first session's files;
- the journal and the workspace directories;
- with `--failure-paths`, a worker restart during a command, and a kill of the VM running one.

**On a host with the control plane, add `--auth`** and leave `SH_REQUIRE_AUTH=true` on. Every turn
then goes through the real `mocactl run`, as two users:

- It stands in for `mocactl login`: it mints one API token per user (`p4smoke:a`, `p4smoke:b`) with
  the control plane's own signing key, read from `/etc/serverless-harness/credentials/`. That is why
  it runs as root.
- Node writes each token straight into a `0600` `mocactl/auth.json` under the run's `--out`
  directory; it never appears on a command line. A token lives one hour.
- Each user stores a bearer inference credential, `p4-smoke-mock`, whose endpoint is the mock
  (`SMOKE_MODEL_URL`, default `http://127.0.0.1:18099`). Its secret is the string
  `mock-not-a-secret`.
- Session B belongs to the **second** user. Each user must read their own session (200), and the
  second must get a 404 on session A.
- `--control-plane URL` defaults to `http://127.0.0.1:8090`.

```bash
sudo systemd-run --unit p4-mock-anthropic -p DynamicUser=yes \
  /usr/bin/node /opt/serverless-harness/deploy/microvm/mock-anthropic.mjs --port 18099
printf 'SH_MODEL_CUSTOM=1\nSH_MODEL=mock-p4\nSH_MODEL_BASE_URL=http://127.0.0.1:18099\nANTHROPIC_AUTH_TOKEN=mock-not-a-secret\n' |
  sudo tee /etc/serverless-harness/p4-smoke.env >/dev/null
sudo mkdir -p /etc/systemd/system/sh-supervisor.service.d
printf '[Service]\nEnvironmentFile=/etc/serverless-harness/p4-smoke.env\n' |
  sudo tee /etc/systemd/system/sh-supervisor.service.d/90-p4-smoke.conf >/dev/null
sudo systemctl daemon-reload && sudo systemctl restart sh-supervisor
sudo deploy/microvm/p4-turn-smoke.sh --failure-paths          # auth off
sudo deploy/microvm/p4-turn-smoke.sh --auth --failure-paths   # control plane
```

Put the settings in an `EnvironmentFile=`, not an `Environment=` line. Values from
`EnvironmentFile=` override `Environment=`, and a later file overrides an earlier one, so only a file
loaded after `supervisor.env` wins over an `SH_MODEL` or `ANTHROPIC_*` already set there. Remove the
real-model drop-in from [Run a turn](microvm-tier.md#run-a-turn) during the check.

On a host with both tiers, the check runs in the microVM tier: `--auth` creates every session with
`--option sandboxTier=microvm`. Without `--auth`, a turn has no session, so it runs in the default
tier, and the check then requires `SH_SANDBOX_DEFAULT_TIER=microvm` in `microvm-tiers.env`. So
either use `--auth`, or re-run `setup-microvm.sh` with `SH_SANDBOX_DEFAULT_TIER=microvm`. On a host
without tiers, it requires that no `sh-sandbox-*` container exists.

It exits 0 and prints `PASS` when every check held. Each run writes to a fresh private directory and
names it on its last line: `PASS (/tmp/p4-smoke-XXXXXX)`. With `--auth`, a named `--out` must not
exist yet: the run creates it `0700`, because it holds the API tokens, and refuses an existing path
or a symlink.

Afterwards, point the supervisor back at the real model:

```bash
sudo rm /etc/systemd/system/sh-supervisor.service.d/90-p4-smoke.conf /etc/serverless-harness/p4-smoke.env
sudo systemctl daemon-reload && sudo systemctl restart sh-supervisor
sudo systemctl stop p4-mock-anthropic
```

**After an `--auth` run, clean up** the two sessions (the failure-path turns run in session A), each
user's mock credential, each user's empty record in the control plane, the sessions' workspaces, and
the run's directory, which holds the tokens. The deletes use the run's tokens, which **expire one
hour after the run**: clean up within that hour, or run the check again for fresh tokens. Each delete
prints its HTTP code. A session delete answers `204`, or `202` if a turn is still in flight (the
session is deleted either way). A credential delete answers `204`. `401` means the token expired.

```bash
O=/tmp/p4-smoke-XXXXXX   # the directory the run named
cp=http://127.0.0.1:8090
for s in a b; do
  id="$(sudo cat "$O/session-$s")"
  if [ -n "$id" ]; then
    sudo curl -sS -o /dev/null -w "session $s: %{http_code}\n" -X DELETE -H @"$O/xdg-$s/api.hdr" "$cp/v1/sessions/$id"
    sudo rm -rf "/srv/workspaces/$id"
  fi
  sudo curl -sS -o /dev/null -w "credential $s: %{http_code}\n" -X DELETE -H @"$O/xdg-$s/api.hdr" \
    "$cp/v1/credentials/p4-smoke-mock"
  # The file store names a subject's record by the first 16 hex digits of sha256(subject).
  sudo rm -f "/var/lib/moca-control-plane/$(printf %s "p4smoke:$s" | sha256sum | cut -c1-16).json"
done
sudo rm -rf "$O"
```
