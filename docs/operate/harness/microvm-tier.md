---
sidebar_position: 11
---

# MicroVM tier

> **Preview.** The microVM tier is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [Limits](#limits).

Use this page to add microVM sandboxes to a [single-VM](single-vm.md) Moca Harness install. The
Firecracker `microvm-worker` runs on the same KVM host and attaches to the relay under its own relay
token. Every command of every session then runs in a fresh Firecracker microVM, over a per-session
workspace at `SH_WORKSPACE_ROOT/<session id>`. The workspace persists between turns; the VM does
not.

`deploy/microvm/setup-microvm.sh` reads the single-VM install's env files and never edits them. It
adds its own files and systemd drop-ins. For mixed hosts, memory sizing, session templates, guest
egress and the worker's logs, see [Operate the microVM tier](microvm-operations.md).

> **Read [Limits](#limits) before a demo.** A microVM has **no network device**. `curl` and `git`
> reach only the hosts on `moca-egress`'s allowlist, without credentials
> ([Guest egress](microvm-operations.md#guest-egress)); anything else fails inside the VM.

Moca Sandbox runs the same `microvm-worker` and snapshots on its own KVM hosts; to set those up, see
[Install Moca Sandbox](../sandbox-service/install.md).

Tested on Amazon Linux 2023 with nested virtualization, Firecracker v1.17.0 and guest kernel
`vmlinux-6.18.44`, 2026-10-01.

## Prerequisites

- **Moca Harness installed and running on this host** ([Single VM](single-vm.md)).
  `setup-microvm.sh` needs its `relay.env`, `sh-relay.service` and the `sh-redis` container.
- **`sudo` must find podman.** podman-static installs under `/usr/local/bin`, and on some hosts
  `sudo`'s `secure_path` leaves that out. If `sudo podman version` says `command not found`, run
  every `sudo` command on this page as `sudo env PATH="/usr/local/bin:$PATH" …`.
- **`/dev/kvm`, cgroups v2 and no swap.** Use bare metal, or an instance type with nested
  virtualization.
- **Memory.** The shipped unit budgets 24 GiB for VMs and asserts at least 23G of physical memory,
  so it refuses to start on a smaller host. On a smaller host, set `MICROVM_MAX_COMMITTED_MB` at
  install (see [Install](#install)).
- **Firecracker and the jailer** at `/usr/local/bin/firecracker` and `/usr/local/bin/jailer`, where
  the unit expects them. Firecracker v1.17.0 from its release tarball works.
- **Go** on root's `PATH`. `build-snapshot.sh` builds the guest agent, and `setup-microvm.sh` builds
  the worker and `moca-egress`, unless `MICROVM_BIN` and `MOCA_EGRESS_BIN` name prebuilt binaries.
  To build the proxy by hand:
  `cd remote-worker && CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w' ./cmd/moca-egress`.

## Build the golden snapshot

A microVM restores from one golden snapshot: a kernel, a rootfs, the guest agent, and a paused VM's
memory, pinned by `manifest.json`. Build it **on the instance type that will run it**. Restore needs
identical hardware, so `build-snapshot.sh` records the type, and the worker checks it at start.

To turn a container image into a **sandbox template** (a checked snapshot, a worker for it, and the
id that clients and sessions ask for), follow the
[template onboarding guide](../../../deploy/sbx/template-onboarding/GUIDE.md) instead. Its tools run
these same scripts, and it covers images that are not Moca's own (a SWE-bench instance image, for
example). The steps below build one snapshot by hand.

**1. A guest kernel.** Firecracker's CI publishes one. This is its `getting-started.md` recipe,
kernel only:

```bash
ARCH="$(uname -m)"; S3="https://s3.amazonaws.com/spec.ccfc.min"
CI=$(curl -fsSL "$S3?list-type=2&prefix=firecracker-ci/&delimiter=/" \
  | grep -oP "(?<=<Prefix>)firecracker-ci/[0-9]{8}-[^/]+/(?=</Prefix>)" | sort | tail -1)
KEY=$(curl -fsSL "$S3?list-type=2&prefix=${CI}${ARCH}/vmlinux-" \
  | grep -oP "(?<=<Key>)(${CI}${ARCH}/vmlinux-[0-9]+\.[0-9]+\.[0-9]{1,3})(?=</Key>)" | sort -V | tail -1)
curl -fsSL -o "vmlinux-${KEY##*vmlinux-}" "$S3/$KEY"
```

**2. The rootfs: the sandbox image's own filesystem.** The microVM tier then offers the same tools
as the container tier. `build-rootfs.sh` only reads the image: it runs `podman create`, then
`podman export`, then removes the temporary container.

```bash
cd /opt/serverless-harness
sudo mkdir -p /srv/moca-369-build
sudo deploy/microvm/build-rootfs.sh --out /srv/moca-369-build/rootfs \
  --image ghcr.io/rossoctl/moca-remote-worker:latest   # the image setup-vm.sh runs
```

Pass `--image` explicitly, with the image the single-VM install runs (its `SANDBOX_IMAGE`): `sudo`
resets the environment, so a `SANDBOX_IMAGE` exported in your shell does not reach the script. It
refuses an image missing any of `bash git rg python3 base64 file ls cat`. It strips the container
worker binary and records the image and its digest in `/etc/moca-rootfs-source` inside the tree.

It **pulls the image on every run**, because a snapshot is built once and runs for a long time, and
a rootfs exported from a stale `:latest` would outlive the image it was meant to track. A failed
pull stops the build. `SH_SKIP_PULL=1` exports the local copy instead, for an offline host or an
image you built here, and refuses if there is no local copy.

**3. The snapshot:**

```bash
sudo deploy/microvm/build-snapshot.sh --kernel /path/to/vmlinux-6.18.44 \
  --rootfs /srv/moca-369-build/rootfs --agent /opt/serverless-harness/remote-worker \
  --image default --vmm firecracker --guest-ram-mb 256 --out /srv/snapshots/default
```

`/srv/snapshots/default` is where the shipped unit looks (`SH_SNAPSHOT_DIR` plus
`SH_SNAPSHOT_IMAGE`). The script boots the VM, probes the guest for its tools, snapshots it, then
proves the result by restoring one VM and running `true` (or `--verify-command`) in it.

Optional flags, all off by default:

- `--vcpus N` (1–32, default 1): the guest's vCPUs, recorded in the manifest as `vcpus`.
- `--workspace-mb N` (256–65536, default 2048): the size in MiB of the Firecracker workspace drive,
  the guest's `/dev/vdb` and `/workspace`, recorded as `workspace_mb`. A restored guest keeps the
  drive size its snapshot was built with and cannot mount a larger image, so choose the size at
  build time. A worker's per-run `workspace.img` (`SH_WORKSPACE_IMAGE_MB`) must match it; a worker
  configured larger refuses to start, naming both sizes. Not for `cloud-hypervisor`, whose
  `/workspace` is a virtio-fs directory.
- `--skip-git-identity-check`: build an image with no git identity, one that refuses agent commits
  on purpose (for example, a benchmark testbed whose patch must stay a diff against a fixed
  baseline). The skip is logged. An image with no git at all passes the check without it.
- `--guest-home /tmp/DIR`: give guest commands a writable `HOME`, created on the `/tmp` tmpfs. The
  default `HOME=/` is on the read-only rootfs. The new HOME starts empty, so a git identity set in
  the image as root does not apply; add `--guest-home-gitconfig` to copy the image's root git
  config (`/root/.gitconfig`, `/root/.config/git`) into it.
- `--verify-command CMD` (with `--verify-timeout-s N`, 1–86400, default 600): a bash command the
  last step runs in the restored VM in place of `true`, in `/workspace` once it is mounted the way a
  worker mounts it. Use it to seed and probe a template's workspace (say, run a test suite). A
  nonzero exit fails the build and logs the last 16 KiB of output. Nothing is published, so a
  snapshot that cannot do its job never reaches a worker.
- `--egress-ca PATH`: bake an interception CA into the snapshot's trust store (see
  [Guest egress](microvm-operations.md#guest-egress)).

**Check the manifest.** Its `capabilities` must include the container tier's full set,
`bash rg base64 file python3 git`, for example
`["base64","bash","curl","file","git","python3","rg"]`. A missing entry means the rootfs lacks
the tool, and every command that needs it will fail.

**What the snapshot's init provides.** It links `/dev/fd`, `/dev/stdin`, `/dev/stdout` and
`/dev/stderr` to `/proc/self/fd`, so bash's `<(...)` works. Its `/var` is the image's own `/var`
with a tmpfs overlay: writable and fresh in every VM, and still holding what the image put there
(without overlayfs in the guest kernel, init copies `/var` into a tmpfs instead). The build checks
all of these in the guest and fails without them.

**How the manifest is verified.** `manifest.json` records the sha256 of every file (kernel, rootfs,
agent, vmstate, memory file; for Cloud Hypervisor, `ch-config.json`) and one `hash` over every field
and digest, marked `"hash_version": 2`. Any edit to the manifest is refused at worker start. The
worker re-hashes the kernel, rootfs, agent and vmstate at every start, and the memory file only with
`SH_VERIFY_MEMFILE=1` (a full read of the guest's RAM). A snapshot built without `hash_version`
still verifies under its older rule (a hash over kernel, rootfs and agent only) until you rebuild
it.

The **verify cache** (on by default) spares the re-read. A file is hashed in full once on this host,
and while its device, inode, size and mtime are unchanged, a later start trusts that hash. An entry
is written only after a full hash matched the manifest, and the cached digest is still compared
with the manifest at every start. ctime is not checked, because every restore hardlinks and chowns
the snapshot's files. The cost: a same-size rewrite whose mtime is then set back (`touch -d`) is
trusted. Only root can write those files, and root can rewrite the cache too. `SH_VERIFY_CACHE=0`
turns the cache off; `SH_VERIFY_CACHE_PATH` or `SH_VERIFY_CACHE_DIR` moves it (Moca Sandbox keeps it
under `/srv/sbx/verify-cache`). `build-snapshot.sh` seeds the cache after it publishes, with
`microvm-worker -verify-snapshot OUT` (`--worker-bin`, default `/usr/local/bin/microvm-worker`;
best effort, it never fails a build). The memory file's pin still reads the whole memory file at
every start.

On a host whose root is a network block volume, starting many workers is bound by how fast the disk
reads snapshots. Raise the volume's throughput first; after that, the verify cache leaves the memory
file as the bulk of each start's read.

## Install

```bash
cd /opt/serverless-harness
sudo deploy/microvm/setup-microvm.sh                                  # a >= 24 GiB host
sudo MICROVM_MAX_COMMITTED_MB=8192 deploy/microvm/setup-microvm.sh    # a smaller host (16 GiB here)
```

**What it reads:** `SH_RELAY_PORT` from the installed `relay.env`. A quoted value is unquoted the
way systemd does it, a missing one falls back to 8443 as the relay does, and a non-numeric one is
refused. It also checks that `sh-relay.service` is installed and that the golden snapshot exists.

**What it writes:**

| File                                                                                                | Contents                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/usr/local/bin/microvm-worker`                                                                     | built from `remote-worker/cmd/microvm-worker` (or `MICROVM_BIN`)                                                                                                                                                                               |
| `/usr/local/bin/moca-egress`                                                                        | built from `remote-worker/cmd/moca-egress` (or `MOCA_EGRESS_BIN`)                                                                                                                                                                              |
| `/etc/systemd/system/moca-egress.service`                                                           | the shipped file, verbatim                                                                                                                                                                                                                     |
| `/etc/serverless-harness/moca-egress.env` (0644)                                                    | `MOCA_EGRESS_ALLOW=`, written only if absent (see [Guest egress](microvm-operations.md#guest-egress))                                                                                                                                          |
| `/etc/systemd/system/microvm-worker.service`, `microvm-vms.slice`                                   | the shipped files, verbatim                                                                                                                                                                                                                    |
| `/etc/serverless-harness/microvm-worker.env` (0600)                                                 | `RELAY_ADDR=127.0.0.1:<SH_RELAY_PORT>`, `SANDBOX_ID`, `SANDBOX_TOKEN`, `SH_WORKSPACE_IDLE=8h`                                                                                                                                                  |
| `/etc/serverless-harness/microvm-relay.env` (0600)                                                  | `SH_RELAY_TOKEN_<sandbox id>=<the same token>`                                                                                                                                                                                                 |
| `sh-relay.service.d/50-moca-microvm.conf`                                                           | `EnvironmentFile=` the relay file above                                                                                                                                                                                                        |
| `microvm-worker.service.d/50-moca-p6.conf`                                                          | `EnvironmentFile=` the worker file; `After=`/`Wants=sh-relay.service`                                                                                                                                                                          |
| `microvm-worker.service.d/60-moca-memory.conf`                                                      | only with `MICROVM_MAX_COMMITTED_MB`: the budget, plus `AssertMemory=` reset and re-asserted at 90% of it. The reset clears **every** assertion, so the drop-in also re-states the shipped unit's others, `AssertPathExists=/dev/kvm` included |
| `/etc/serverless-harness/microvm-tiers.env` (0644)                                                  | only on a host that also has container sandboxes: `SH_SANDBOX_TIERS=container,microvm`, `SH_SANDBOX_DEFAULT_TIER` (the given value, else the stored one, else `container`). Removed on a microVM-only host and by `--remote`                   |
| `sh-supervisor.service.d/50-microvm-tiers.conf`, `sh-control-plane.service.d/50-microvm-tiers.conf` | with it: `EnvironmentFile=` the tiers file, ONE file for both units so they cannot disagree                                                                                                                                                    |

On a host that also runs container sandboxes, read
[Container sandboxes and microVMs on one host](microvm-operations.md#container-sandboxes-and-microvms-on-one-host)
first: the install checks the containers before it writes anything.

**The token:**

- It is generated once and never rotated. The relay's copy (`microvm-relay.env`) is the source of
  truth when it exists, so a token edited by hand into `microvm-worker.env` is reverted on the next
  run. To rotate, delete both files and re-run. The relay's file is rewritten from scratch on every
  run, so changing `MICROVM_SANDBOX_ID` leaves no stale token valid. (After `--remote`, the worker's
  file holds the cluster's token. Switching back takes the relay's copy instead, and a worker file
  with `RELAY_TLS=true` never donates its token to the local relay.)
- The relay checks `SH_RELAY_TOKEN_<id>` before the global `SH_RELAY_TOKEN`, so the container
  tier's token does not also admit this worker.
- The worker's file never carries the relay's exec token.

**The sandbox id must use underscores, not dashes** (`^[A-Za-z_][A-Za-z0-9_]*$`, default
`moca_microvm_0`). The id becomes part of an environment variable name, and systemd drops a name
that contains a dash, with `Ignoring invalid environment assignment
'SH_RELAY_TOKEN_sbx-microvm-1=dashed'`. The attach would then fail with nothing pointing at why. The
worker's own default id, `sbx-microvm-1`, has exactly that problem, so the installer refuses dashed
ids.

**What it restarts, and when:**

- **The relay:** only when its drop-in or token file changed (a first install or a new sandbox
  id). In-flight turns fail and are retried.
- **The worker:** stopped, its presence record cleared, then started, whenever its binary, unit,
  drop-ins or env file changed. It is also started if it is not running (for example, `failed`
  after a snapshot problem).
- **The supervisor and the control plane:** `try-restart`ed, never started, when the tiers file or
  its drop-ins were written or removed. A stopped unit reads them on its next start. A unit that is
  not installed is skipped; its drop-in is still written, for the `setup-vm.sh` run that installs
  it.
- **A running, unchanged worker is left alone.**

The install finishes only when the relay has recorded the worker in `sh:sandbox:records`, which is
what the supervisor leases from. The installer waits for it (`MICROVM_ATTACH_TIMEOUT`, default 60s).
With `--remote` there is no local record to read. The installer waits instead for the worker's own
`attached, serving execs` line, which must then hold for `MICROVM_ATTACH_SETTLE` seconds (default
5, at least 1) with no reconnect, all within `MICROVM_ATTACH_TIMEOUT`.

**A re-run changes nothing** when nothing changed: it prints `nothing to change` and restarts
nothing. Your edits to `microvm-worker.env` are kept, including `SH_WORKSPACE_IDLE` and any added
lines, except the token (above). They take effect after
`sudo systemctl restart microvm-worker.service`.

The worker's banner in `journalctl -u microvm-worker` confirms the result:

```
microvm-worker: relay=127.0.0.1:9443 sandbox_id=moca_microvm_0 tls=false vmm=firecracker D=2 guest=256MiB budget=8192MiB slots=16 workspace_idle=8h0m0s
microvm-worker: attached, serving execs
```

On a small budget it also warns that 16 slots at standby depth 2 could commit more VMs than the
budget allows. Two or three sessions stay far below that. For more, see
[Size the memory budget](microvm-operations.md#size-the-memory-budget).

## Run a turn

These are single-user, **unauthenticated** `/turn` calls. They need `SH_REQUIRE_AUTH=false` in
`supervisor.env`. To test through the control plane instead, with `SH_REQUIRE_AUTH=true` left on,
use the [automated check](microvm-operations.md#automated-check-no-model-needed) with `--auth`.

> **The supervisor listens on `0.0.0.0:8080`.** With auth off, anyone who can reach that port can
> run code in your sandboxes and spend the model credential configured below. Turn auth off only on
> a host where port 8080 is reachable from nowhere else: no security-group or firewall rule for it.
> Use an SSH tunnel to reach it. Turn auth back on when you are done.

When `setup-vm.sh` installed the control plane, `SH_REQUIRE_AUTH=true` is the default:

```bash
sudo sed -i 's/^SH_REQUIRE_AUTH=.*/SH_REQUIRE_AUTH=false/' /etc/serverless-harness/supervisor.env
sudo systemctl restart sh-supervisor
# ... the turns below ...
sudo sed -i 's/^SH_REQUIRE_AUTH=.*/SH_REQUIRE_AUTH=true/' /etc/serverless-harness/supervisor.env
sudo systemctl restart sh-supervisor
```

Omit `sessionId` to create a new session; the response names it. A `sessionId` the backend has never
seen gets a 404.

```bash
curl -sS -X POST http://127.0.0.1:8080/turn -H 'content-type: application/json' \
  -d '{"prompt":"In your sandbox: write the output of uname -a and python3 --version to notes.txt, initialise a git repository, commit notes.txt, and tell me the commit hash."}' | tee turn1.json
S=$(node -pe 'JSON.parse(require("fs").readFileSync("turn1.json","utf8")).sessionId')
curl -sS -X POST http://127.0.0.1:8080/turn -H 'content-type: application/json' \
  -d "{\"sessionId\":\"$S\",\"prompt\":\"Show me git log --oneline and the contents of notes.txt.\"}"
```

On a host with both tiers, an unauthenticated `/turn` runs in the default tier, `container` unless
`SH_SANDBOX_DEFAULT_TIER=microvm`, so the microVM worker's journal shows nothing.

**Verify that the commands ran in microVMs.** The worker logs one line per command. Each line names
the session's workspace and the VM that ran it, never the command:

```bash
sudo journalctl -u microvm-worker | grep 'vmpool: exec' | grep "workspace_key=\"$S\""
sudo ls /srv/workspaces/   # one directory per session
```

Each command has a distinct `vm=`, and turn 2 sees turn 1's file and commit. For every field of the
line, see [Read the worker's journal](microvm-operations.md#read-the-workers-journal).

**A model with a direct Anthropic key.** A host with no gateway can use the public API with
`ANTHROPIC_API_KEY` alone. Set **no** `ANTHROPIC_BASE_URL` and **no** `ANTHROPIC_AUTH_TOKEN`:

- `ANTHROPIC_BASE_URL` sends requests, **with your key** in `x-api-key`, to that URL instead of
  Anthropic.
- `ANTHROPIC_AUTH_TOKEN` sends a Bearer token and strips `x-api-key`, so your key is not used.

This works only under `MOCA_TENANCY=single`, the `deploy/vm` default; `multi` removes ambient keys
at boot. Keep the key in a root-only env file, not in an `Environment=` line, which `systemctl show`
would reveal to any user:

```bash
sudo install -m 0600 -o root -g root /dev/null /etc/serverless-harness/p4-real-model.env
sudoedit /etc/serverless-harness/p4-real-model.env   # ANTHROPIC_API_KEY=… and SH_MODEL=claude-haiku-4-5
sudo mkdir -p /etc/systemd/system/sh-supervisor.service.d
printf '[Service]\nEnvironmentFile=/etc/serverless-harness/p4-real-model.env\n' |
  sudo tee /etc/systemd/system/sh-supervisor.service.d/91-p4-real-model.conf >/dev/null
sudo systemctl daemon-reload && sudo systemctl restart sh-supervisor
```

## Uninstall

```bash
sudo systemctl disable --now microvm-worker.service
sudo systemctl stop microvm-vms.slice
sudo podman exec sh-redis redis-cli HDEL sh:sandbox:records moca_microvm_0
sudo rm -rf /etc/systemd/system/microvm-worker.service.d \
  /etc/systemd/system/sh-relay.service.d/50-moca-microvm.conf \
  /etc/systemd/system/microvm-worker.service /etc/systemd/system/microvm-vms.slice \
  /etc/serverless-harness/microvm-worker.env /etc/serverless-harness/microvm-relay.env \
  /usr/local/bin/microvm-worker
sudo rmdir /etc/systemd/system/sh-relay.service.d 2>/dev/null || true
sudo systemctl daemon-reload && sudo systemctl restart sh-relay.service
# the sandbox tiers, on a host that also ran container sandboxes ("Container sandboxes and microVMs on one host", in microvm-operations.md):
sudo rm -f /etc/serverless-harness/microvm-tiers.env \
  /etc/systemd/system/sh-supervisor.service.d/50-microvm-tiers.conf \
  /etc/systemd/system/sh-control-plane.service.d/50-microvm-tiers.conf
# try-restart only the units installed: an install from before the control plane existed has no
# sh-control-plane.service, and systemd refuses a try-restart of a unit it cannot find
sudo systemctl daemon-reload && sudo systemctl try-restart sh-supervisor
[ ! -f /etc/systemd/system/sh-control-plane.service ] || sudo systemctl try-restart sh-control-plane
# the model and check settings from "Run a turn" and "Automated check", if present:
sudo rm -f /etc/systemd/system/sh-supervisor.service.d/90-p4-smoke.conf \
  /etc/systemd/system/sh-supervisor.service.d/91-p4-real-model.conf \
  /etc/serverless-harness/p4-smoke.env /etc/serverless-harness/p4-real-model.env
sudo systemctl daemon-reload && sudo systemctl restart sh-supervisor.service
# DELETES every session's workspace (their files, repositories and work), not just the tier:
sudo rm -rf /srv/snapshots/default /srv/workspaces/* /srv/jail/* /srv/moca-369-build
```

Removing `p4-real-model.env` matters: it holds a live API key. Templated workers have their own
uninstall (see [Session templates](microvm-operations.md#session-templates)), and `moca-egress` is
left installed.

Restarting the relay drops its copy of the worker's token. Remove `microvm-relay.env` and its
drop-in together: the drop-in's `EnvironmentFile=` is required, so with the file gone and the
drop-in left, `sh-relay` does not start.

Afterwards, `systemctl status microvm-worker` reports the unit not found, and
`sudo podman exec sh-redis redis-cli HKEYS sh:sandbox:records` no longer lists `moca_microvm_0`.

## With Moca Harness on Kubernetes instead

When Moca Harness runs in an OpenShift cluster rather than on this host, the same microVM worker
attaches to the in-cluster relay over TLS. `deploy/k8s/setup.sh` issues a bundle per host, and
`sudo deploy/microvm/setup-microvm.sh --remote <bundle>` installs it. Everything above about the host
itself (KVM, Firecracker, the snapshot, the memory budget) still applies.

Of a local single-VM install, only the tier files are touched. On a host that a mixed local install
tiered, `--remote` removes `microvm-tiers.env` and both drop-ins and `try-restart`s the installed
`sh-supervisor` and `sh-control-plane`: the host's only microVM worker now attaches to the cluster's
relay, so the local install is container-only and untiered from then on. Remote mode also writes
`/etc/serverless-harness/microvm-relay-ca.crt` (when the bundle carries a CA) and the drop-in
`microvm-worker.service.d/50-moca-remote.conf` in place of `50-moca-p6.conf`.

For the cluster side, see [Add microVM hosts](kubernetes-microvm-hosts.md).

## Limits

- **No guest network.** A microVM has no network device, no DNS and no NAT. `curl` and `git` reach
  only the allowlist in [Guest egress](microvm-operations.md#guest-egress), through the proxy, and
  carry no credentials. Demonstrate the tier on local content or on allowlisted hosts.
- **No per-session binding on the exec path.** Any holder of the relay's exec token
  (`MOCA_RELAY_EXEC_TOKEN`) can target any session's workspace.
- **A fresh VM per command.** Tearing the VM down is a large share of each command's time.
- **Idle workspaces are deleted.** A workspace idle longer than `SH_WORKSPACE_IDLE` (8 hours as
  installed) is deleted, and the next turn reports a workspace reset
  ([Workspace lifetime](microvm-operations.md#workspace-lifetime)).
- **About four or five recently active sessions per host at a 8192 MiB budget.** The ceiling counts
  sessions that took a turn in the last two minutes or so, not commands in flight. Past it, turns
  answer 503 with `Retry-After` rather than overcommit the host
  ([Size the memory budget](microvm-operations.md#size-the-memory-budget)).
- **A workspace lives on one sandbox.** A session that moves (its sandbox gone past the grace
  period) starts on an empty workspace; nothing copies it.
- **Not tested:** Cloud Hypervisor at scale, a host reboot, and a host at its memory ceiling end to
  end (the eviction and the 503 are covered by unit tests).
