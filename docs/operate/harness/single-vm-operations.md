---
sidebar_position: 3
title: Operate a single VM
description: Upgrade, re-run, reboot and configure a single-VM Moca Harness install, and keep its Redis data.
---

# Operate a single VM

> **Preview.** The single-VM deployment is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](single-vm-network-and-limits.md#limits).

Use this page after you have installed Moca Harness with [Single VM](single-vm.md). It covers
re-runs and upgrades, reboots, the sandbox image, Redis persistence and the settings that are not
in the shipped env files.

## Re-run setup-vm.sh

Re-running `sudo ./deploy/vm/setup-vm.sh` is how you apply a changed env file or a new checkout.
It never overwrites an env file you edited, and it restarts what it owns, so a change does not wait
for the next reboot:

- It restarts `sh-relay.service` on every run.
- It reloads the sandbox firewall table directly. Its unit is only started, never restarted: a
  restart would also restart `podman-restart.service` and every `--restart=always` container.
- It `try-restart`s `sh-supervisor.service`: restarted if running, left stopped if not. So the
  script never starts a supervisor whose `SH_TURNS_PER_WORKER` is not set.
- It restarts `sh-control-plane.service` once `SH_GITHUB_CLIENT_ID` and `SH_PUBLIC_HARNESS_URL`
  are both set, and only `try-restart`s it until then.
- It recreates the sandbox containers (`podman run --replace`), on a freshly pulled image (see
  [The sandbox image is pulled on every run](#the-sandbox-image-is-pulled-on-every-run)).
- It leaves Redis running unless the container differs from what the script would start (see
  [Redis persistence](#redis-persistence)), so a re-run keeps every session.

**An unconfigured control plane fails on every boot.** `sh-control-plane.service` is enabled even
before it is configured. With no `SH_GITHUB_CLIENT_ID`, it refuses to boot, systemd retries it, and
after 5 starts in 10 seconds it is left `failed`, with `systemctl is-system-running` reporting
`degraded`. This repeats on each boot until you set `SH_GITHUB_CLIENT_ID` and
`SH_PUBLIC_HARNESS_URL` and re-run `setup-vm.sh`. With the client id set but no
`SH_PUBLIC_HARNESS_URL`, it boots, advertising no harness. To opt out, run
`sudo systemctl disable sh-control-plane.service`; a later re-run of `setup-vm.sh` enables it
again.

## Upgrade an existing VM

**Pull, then re-run `setup-vm.sh`. Do not just restart the services.** The relay refuses to boot
without `MOCA_RELAY_EXEC_TOKEN`, which only `setup-vm.sh` creates.

```bash
cd /opt/serverless-harness
git pull && git submodule update --init --recursive
cd pi-fork && npm ci && npm run build && cd ..
pnpm install
sudo ./deploy/vm/setup-vm.sh
```

What a re-run changes on an older install:

- **The relay's exec listener.** On a VM whose `relay.env` has no `MOCA_RELAY_EXEC_ADDR` and whose
  `supervisor.env` dials `127.0.0.1:9443`, the script moves both files together to the loopback
  exec listener `127.0.0.1:9444`. Any other disagreement (one file moved and not the other, or two
  different ports) stops the script with a message naming both values.
- **The control plane.** On a VM installed without it, the re-run installs it: it writes
  `control-plane.env`, installs `sh-control-plane.service`, generates the secrets into
  `/etc/serverless-harness/credentials/`, and adds `SH_SESSION_TOKEN_PUBLIC_KEYS` and
  `SH_CONTROL_PLANE_URL` to `supervisor.env`. It also sets **`SH_REQUIRE_AUTH=true`**: from then
  on, a `/turn` without a session token is refused. A tool that calls `/turn` directly (a load
  test, say) needs `SH_REQUIRE_AUTH=false` set back in `supervisor.env`. Later re-runs keep that
  choice.
- **Hand-written control-plane settings stop the script, naming the line.** `SH_EXCHANGE_TOKEN` in
  `supervisor.env`, or any of the three secrets in either env file, must now be a systemd
  credential: move the value into its file under `credentials/` (mode 0600), or delete the line
  to have a new value generated. A `SH_SESSION_TOKEN_PUBLIC_KEYS` line with no private key beside it
  is half a keypair: delete it, and the re-run generates a matching pair. A hand-set
  `SH_CONTROL_PLANE_URL` is replaced by this VM's on the run that generates the pair.

An upgraded `supervisor.env` may keep an old comment block about caller authentication and a
commented `#SH_EXCHANGE_TOKEN=` line. Both are inert and can be deleted.

For upgrade steps that apply to every install path, see [Upgrades](../day-2/upgrades.md).

## Turn on async turns

Async turns let a turn submitted to the control plane (`POST /v1/sessions/{id}/turns`) finish even
if the caller disconnects. To turn them on, uncomment `SH_ASYNC_DRAIN=1` in `supervisor.env` and
restart `sh-supervisor`. Every worker then also drains the control plane's turn queue. Nothing else
changes: the drain uses the `SH_CONTROL_PLANE_URL` and `SH_EXCHANGE_TOKEN` the VM already has.

How the drain shares capacity with interactive turns:

- **`SH_TURNS_PER_WORKER` is shared.** There is no reserved headroom, so a deep queue can occupy
  every slot. `async_claim_denied_full` on the admin `/metrics` counts claims refused for that
  reason.
- **`SH_TURNS_PER_SUBJECT` is shared too**, so one owner's running fan-out cannot also fill the
  worker with interactive turns. A queued turn claimed past its owner's cap is handed back unrun
  (counted as `async_deferred_subject`) and waits out the 90-second reclaim window.
- **That cap does not pace an async-only drain.** A worker runs one queued turn at a time, so queued
  work alone never reaches it, and one owner's deep backlog is still served before another owner's
  single turn. `MOCA_ASYNC_RUNNING_PER_OWNER` bounds an async-only drain across every worker,
  because it counts in Redis. It is unset by default, which suits a single-user VM. A deferral costs
  the queued turn the same 90 seconds.

## Reboots

All three units are `WantedBy=multi-user.target`, so systemd brings back the relay, the control
plane and the supervisor on boot. The containers need one more thing. `--restart=always`, which
`setup-vm.sh` passes to Redis and every sandbox, covers a container that exits, but not a host
reboot (`podman-run(1)`). So `setup-vm.sh` also enables `podman-restart.service`. Without it, the
units would come back while Redis and every sandbox stayed down: `sh:sandbox:records` empty and every
turn failing, on a VM that otherwise looks healthy.

If your podman build has no `podman-restart.service`, `setup-vm.sh` warns and the bring-up still
completes. On such a host, re-run `setup-vm.sh` after each reboot before you expect turns to work.

The sandbox firewall unit is ordered before the relay and `podman-restart.service`, and both require
it. If its table fails to load at boot, neither starts. See
[The sandbox firewall](single-vm-network-and-limits.md#the-sandbox-firewall).

## The sandbox image is pulled on every run

`podman run` fetches an image only when the host has no copy of it. So `setup-vm.sh` runs
`podman pull "$SANDBOX_IMAGE"` before it creates the first container. Otherwise a `:latest` pulled
weeks ago would keep running unnoticed. It then logs the image id and creation time:

```
==> pulling ghcr.io/rossoctl/moca-remote-worker:latest
==> sandbox image ghcr.io/rossoctl/moca-remote-worker:latest is 102ed4c1cfb9, created 2026-10-01T…
```

That id is the one `podman images` prints, so it tells you whether the host runs the current image.
**A failed pull stops the bring-up.** The script does not fall back to an unchecked local copy.

To skip the pull, for an offline host or a `SANDBOX_IMAGE` you built on the VM that no registry
serves, set `SH_SKIP_PULL=1`. The script says so and still logs the local image the containers
will run:

```bash
sudo env SH_SKIP_PULL=1 ./deploy/vm/setup-vm.sh
```

`deploy/microvm/build-rootfs.sh` pulls the same way, and accepts `SH_SKIP_PULL=1` too (see
[Build the golden snapshot](microvm-tier.md#build-the-golden-snapshot)).

## Redis persistence

Redis holds the control plane's session and ownership index, the harness's session state, the lease
store and `sh:sandbox:records`. Only the last one heals itself (workers re-register when they
reconnect to the relay). So `setup-vm.sh` starts Redis on a **named volume** (`moca-redis`; set
`MOCA_REDIS_VOLUME` to change it) with **AOF on** (`redis-server --appendonly yes`). The Kubernetes
path has the same shape: a PersistentVolumeClaim plus `appendonly yes`.

You need both. The named volume survives `podman rm`. AOF makes each write durable when it happens;
snapshots alone would lose up to the last `save` window on a reboot.

A re-run inspects the running `sh-redis` first. It leaves the container alone when its image,
published port, `/data` volume and `--appendonly` setting all match what the script would start. If
it does replace the container, it logs which field differed.

The image is Valkey (`docker.io/valkey/valkey:9-alpine`). Once Valkey rewrites the AOF or RDB, only
Valkey can load the data.

For backups, see [Redis backup and recovery](../day-2/redis-backup-recovery.md).

### Hosts whose Redis has no named volume

Older installs started Redis with no named volume, so each re-run moved the data to a fresh
anonymous volume and left the previous one behind. Those sessions are unreachable but not deleted;
`podman volume ls` lists the volumes.

On such a host, the next `setup-vm.sh` run **stops and makes you choose**. Nothing changes, and
`sh-redis` keeps running on its current volume, until you re-run with one of:

```bash
# Migrate the current sessions onto the named volume (what you almost certainly want).
sudo env SH_REDIS_ADOPT_VOLUME=1 ./deploy/vm/setup-vm.sh

# Or: start fresh, leaving them behind — not deleted, but no longer reachable.
sudo env SH_REDIS_ADOPT_VOLUME=0 ./deploy/vm/setup-vm.sh
```

`=1` runs `redis-cli SAVE` on the live container, copies its `dump.rdb` into `moca-redis`, converts
it to an AOF, and starts Redis on the result. It acts only on a container whose `/data` is
anonymous, and it refuses if `moca-redis` already holds data. If any step fails, it puts the host
back as it was (the old volume is only ever read) and says so.

You make this choice once. After either run, `sh-redis` is on the named volume, and `=1` no longer
applies, so it cannot overwrite real sessions in `moca-redis`. To recover sessions from an older,
orphaned volume later, do it by hand.

> **Do not just copy a `dump.rdb` into the volume and start Redis.** With `--appendonly yes`, Redis
> and Valkey load the AOF and **ignore** an existing `dump.rdb`, which gives you a silently empty
> Redis. Load the RDB with appendonly **off** first, then turn it on:
>
> ```bash
> # Inspect candidates first: the newest Mountpoint/dump.rdb mtime is usually the one you want.
> podman volume ls
> podman run --rm -v <old-volume>:/data docker.io/valkey/valkey:9-alpine ls -l /data
> # Load the RDB with appendonly OFF, then convert.
> podman run -d --rm --name redis-recover -v <old-volume>:/data \
>   docker.io/valkey/valkey:9-alpine redis-server --appendonly no
> podman exec redis-recover redis-cli DBSIZE          # non-zero, or you have the wrong volume
> podman exec redis-recover redis-cli CONFIG SET appendonly yes
> podman exec redis-recover redis-cli SHUTDOWN NOSAVE # closes the connection; expected
> ```
>
> Then point `MOCA_REDIS_VOLUME` at that volume and re-run `setup-vm.sh`.

## Configuration outside the env files

**The env files.** `/etc/serverless-harness/supervisor.env` (mode 0640, owned by root) is installed
once from `deploy/vm/env/supervisor.env.example`, and `relay.env` and `control-plane.env` the same
way. systemd reads `EnvironmentFile=` as root, before it drops to `User=harness`, so root ownership
is fine. For every setting, see [Configuration](../../reference/configuration.md).

**`SH_TURNS_PER_WORKER`** has no default anywhere in this deployment. Its right value depends on
your workload, so the supervisor refuses to start without one rather than guess.

Two supervisor settings are deliberately absent from `supervisor.env.example` and from the unit
files. Their defaults are right for a single VM. To change one, add it to `supervisor.env`:

- **`SH_ADMIN_PORT`** (default `8081`): the unauthenticated `/metrics` listener on `127.0.0.1`,
  opened whether or not you set it. `0` asks the kernel for an ephemeral port. A value equal to
  `PORT` is refused.
- **`SH_STATS_INTERVAL_MS`** (default `1000`): how often each worker reports its advisory `stats`.
  Nothing on the routing path depends on it. The workers inherit it from the supervisor's
  environment.

**`SANDBOX_IMAGE`** (default `ghcr.io/rossoctl/moca-remote-worker:latest`) is the image
`setup-vm.sh` runs the sandbox containers from. It is a variable for the script, not an env-file
setting: `sudo SANDBOX_IMAGE=<image> ./deploy/vm/setup-vm.sh`. Docker Compose calls the same thing
`SH_SANDBOX_IMAGE`. The default is a mutable tag, so it is pulled on every run; `SH_SKIP_PULL=1`
uses the host's copy instead.

**`SH_SANDBOX_COUNT`** (default 2) is how many sandbox containers the script starts. `0` starts none,
for a host that runs only [microVM sandboxes](microvm-tier.md).
