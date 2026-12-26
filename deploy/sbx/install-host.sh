#!/usr/bin/env bash
# deploy/sbx/install-host.sh -- install, update or remove one SBX0 template worker on a KVM host
# (docs/specs/2026-10-15-sbx0-internal-sandbox-service-design.md §8.2).
#
#   sudo deploy/sbx/install-host.sh BUNDLE_DIR --snapshot IMAGE [--budget-mb N] [--no-egress] [--force] [--no-wait]
#   sudo deploy/sbx/install-host.sh --agent DIR --token-file PATH --snapshot IMAGE [--budget-mb N] [--no-egress] [--force] [--no-wait]
#   sudo deploy/sbx/install-host.sh --uninstall WORKER_ID [--keep-shared]
#   sudo deploy/sbx/install-host.sh --janitor JANITOR_BUNDLE_DIR
#   sudo deploy/sbx/install-host.sh --uninstall-janitor
#   sudo deploy/sbx/install-host.sh --egress EGRESS_BUNDLE_DIR | --uninstall-egress | --egress-ca-out
#   sudo deploy/sbx/install-host.sh --host-agent HOST_BUNDLE_DIR [--kernel PATH] [--src DIR]
#   sudo deploy/sbx/install-host.sh --uninstall-host-agent
#
# BUNDLE_DIR is deploy/sbx/.generated/workers/<id> from deploy/sbx/setup.sh. IMAGE names a golden
# snapshot under $SBX_SRV/snapshots (deploy/microvm/build-snapshot.sh --out $SBX_SRV/snapshots/IMAGE).
# When deploy/sbx/template-onboarding/template-build.sh wrote a template record for IMAGE
# ($SBX_SRV/templates/IMAGE.json), the worker env carries SH_TEMPLATE_RECORD and SANDBOX_TEMPLATE, so
# the worker checks that record against its snapshot at start; a record for another worker is refused.
# Needs firecracker, jailer and moca-egress in /usr/local/bin (docs/operate/harness/microvm-tier.md; moca-egress:
# CGO_ENABLED=0 go build -o /usr/local/bin/moca-egress ./remote-worker/cmd/moca-egress), and microvm-worker.
# SBX_WORKER_BIN (an absolute path; default /usr/local/libexec/sbx/microvm-worker, SBX0's own build)
# is the microvm-worker SBX0's workers run, never deploy/microvm's /usr/local/bin one, so SBX0 beside
# a P4 worker never runs or replaces the binary that one runs; a missing one is refused before systemd.
# The worker's guest RAM (SH_GUEST_RAM_MB) is the snapshot's (guest_ram_mb in its manifest.json), and
# --budget-mb must hold one session of it; without it the budget is 8192 MiB, or one session's
# minimum when that is larger (a guest over 2357 MiB), and the install says which.
#
# A re-install restarts the worker, and a restart ends what it runs: the reaper kills every VM in its
# slice, and the next start ends every open lease as worker_restart (host_moved when a worker on
# another host adopts a shared lease it did not open). So a re-install of an active
# worker that is busy -- a populated pool-N cgroup in its slice ($SBX_CGROUP_ROOT/sbx.slice/sbx-<id>.slice,
# default /sys/fs/cgroup) or a lease state file with an open lease in its workspace root's
# .lease-state -- is refused before anything is written, with what it found (#1066). --force
# restarts it anyway. The script has no API to the worker: it reads the host.
#
# Guest egress (#623, P4.1): a worker install also installs and starts moca-egress, the host's
# allowlisted egress proxy, before the worker, and wires the worker to its control socket
# (MOCA_EGRESS_CONTROL_SOCK in the worker env). The rules:
#   - One moca-egress per host serves every template worker.
#   - It never clobbers a moca-egress.service this script did not install. A host that also runs
#     deploy/microvm's P6 worker already has one; if $SBX_UNIT_DIR/moca-egress.service exists and the
#     manifest has no `egress unit` line for it, it is reused: the workers are wired to its socket and
#     nothing else is touched.
#   - The binary is the operator's, like microvm-worker: a missing /usr/local/bin/moca-egress is
#     refused before anything is written or systemd is touched.
#   - $SBX_ENV_DIR/moca-egress.env (the allowlist; no secret, 0644) is written ONLY when absent,
#     seeded from MOCA_EGRESS_ALLOW in the environment or else deploy/sbx/egress-allow.env beside
#     this script, so an operator's edit survives a re-run. Restart moca-egress by hand after
#     editing it or rebuilding the binary.
#   - The worker's Wants=/After=moca-egress.service is its own drop-in,
#     sbx-worker@<id>.service.d/egress.conf, never the shared unit's.
#   - --no-egress installs the worker without MOCA_EGRESS_CONTROL_SOCK, the drop-in or an egress unit,
#     so it never starts any moca-egress.service the host has; --egress warns only about egress workers.
#
# Touches ONLY its own files: the template unit, its ExecStopPost= helper
# $SBX_LIBEXEC_DIR/sbx-reap-vms.sh, sbx.slice (and its drop-in sbx.slice.d/memory-accounting.conf),
# sbx-<id>.slice, $SBX_ENV_DIR, and the
# worker's directories under $SBX_SRV. Never another install on the same host. Every file it writes
# is listed in $SBX_ENV_DIR/manifest, and --uninstall is the undo (spec §8.2): it removes the
# worker's files and, once no worker is left in the manifest, stops any template build still running
# in sbx.slice (its sbx-build-<pid>.scope) and removes the shared template unit, its helper,
# sbx.slice with its drop-in, and the moca-egress unit it installed (and its env file, unless the operator edited it). It leaves workspace data in place (the janitor, or the operator, removes that).
# --keep-shared removes only the worker's own files, even for the last worker: the shared units,
# moca-egress and its credential injection stay for the next worker (the host agent's removal of a
# retired build runs it so, so a client's retire never takes a host's egress setup). A plain
# --uninstall of the same id afterwards removes them, once no worker is left.
#
# --egress takes deploy/sbx/.generated/egress (egress.env, egress.token [+ api-ca.crt]) and turns on
# credential injection in the moca-egress this script installed (spec §6.2; refused beside a
# moca-egress.service it did not install). On a host with no moca-egress.service yet (no worker
# installed), it first installs moca-egress as a worker install does (#1130), so a fresh host runs
# --egress first, then builds its snapshots with the CA, then installs workers. It generates the host's interception CA ONCE
# ($SBX_ENV_DIR/egress/ca.crt 0644 and ca.key 0600; a re-run keeps it, to rotate delete both and
# re-run, then rebuild the snapshot), writes the token (0600) and the drop-in
# moca-egress.service.d/sbx-credentials.conf (every file via LoadCredential=: $SBX_ENV_DIR is 0700),
# restarts moca-egress and waits for its socket. Its files are the manifest kind `egress credential
# <path>`. --egress-ca-out prints the CA path (generating it if absent). --uninstall-egress removes
# the drop-in, token and api CA and KEEPS the CA (snapshots are built with it). Once the drop-in
# exists, a worker install refuses a snapshot whose manifest.json egress_ca_sha256 is not the CA's,
# unless it is --no-egress (its guest has no network, so it never meets the CA).
#
# Agent installs (#1139; the self-serve templates design §4.1, §4.2): the host agent installs a
# store build's worker itself, with
#   install-host.sh --agent DIR --token-file $SBX_ENV_DIR/workers/<id>.token --snapshot IMAGE --no-wait [--no-egress] [--force]
# DIR is the host bundle (the agent passes /etc/sbx/host-agent): worker-defaults.env holds the
# deployment's worker settings, exactly RELAY_ADDR, RELAY_TLS, SH_WORKSPACE_IDLE, SH_WORKSPACE_IMAGE_MB,
# SH_LEASE_IDLE_CEILING_S, SH_LEASE_CACHE_DROP_S, SH_LEASE_CACHE_DROP_CEILING_S, SH_LEASE_FPR_ORDER
# and, when set, SH_LEASE_HINTS, SH_LEASE_TIMING, SH_WORKER_SELF_FENCE_SECONDS,
# SH_EXEC_FSYNC_SECONDS and SH_RELAY_LIVENESS (any other line, a SANDBOX_TOKEN or SANDBOX_ID
# included, is refused, naming the key and not its value), checked by the rules a bundle's
# worker.env is; relay-ca.crt, if present, is the relay's CA.
# The worker id is the template record's `worker` ($SBX_SRV/templates/IMAGE.json, which must exist),
# and must be a template worker's (sbx_<template>_<12 hex>). The token file must be exactly
# $SBX_ENV_DIR/workers/<id>.token, a regular file (not a symlink) owned by the user running this
# script (root), of mode 600, holding a three-part JWS (at most 8192 bytes; checked for shape only,
# the relay verifies it): the env file names it (SANDBOX_TOKEN_FILE=) and carries no SANDBOX_TOKEN. An --agent install never enables the unit for
# boot, whatever SBX_WORKER_AT_BOOT says: the host agent starts it from the wanted state (#796). It
# refuses a worker an operator installed (its env file exists and the manifest has no
# `agent-installing <id>` line), before anything is written: the agent never takes one over. The
# other way round, an operator's install (BUNDLE_DIR) over an id the agent installed drops that id's
# agent lines and token file once its `systemctl restart` returned 0, so it becomes the operator's;
# an operator install that fails before that leaves them, and the agent can still repair the worker.
# The manifest marks the agent's workers: `agent-installing <id>` when the install starts (a re-install
# first drops its `agent-installed` line), `agent-installed <id> <sha256 of worker-defaults.env>` only
# once the install is done: after the worker stayed attached, or with --no-wait after `systemctl
# restart` returned 0. A worker counts as installed only with both.
# A failed --agent install (any exit but 0 after `agent-installing`) is rolled back by an EXIT trap:
# the worker's own part of --uninstall --keep-shared (its unit disabled if enable ran, stopped; its
# slice, egress drop-in, relay CA copy, env file, token file and manifest lines removed; then
# daemon-reload). Shared units (moca-egress, the template unit, sbx.slice, read-ahead, the sampler)
# stay. A failed re-install rolls back to nothing, not to the previous install. The trap then prints
# a fixed last line, `deploy/sbx/install-host.sh: the install of <id> failed; everything it wrote for
# <id> is removed (shared units kept)`, and exits 1. The reason the agent reports is the line
# starting `deploy/sbx/install-host.sh:` just before it: a refusal's or a step's own message, or
# `install failed (exit <code>)` for a step that failed without one. An operator's install is never rolled back, as before.
# --no-wait (with BUNDLE_DIR or --agent) restarts the worker and does not wait for it to attach. Without
# it, a worker that does not stay attached within SBX_ATTACH_TIMEOUT fails the install: an --agent
# install is then rolled back like any other failure.
# On a host agent's host (sbx-host-agent-wanted.timer in SBX_UNIT_DIR), the agent stops a registered
# build's worker that no lease wants within about 15 s; an operator's failed wait whose worker is
# then stopped says so (the install is complete): such an install takes --no-wait.
#
# SBX_WORKER_AT_BOOT (0 or 1, default 1) says whether the worker's unit is enabled for boot. With 1 a
# host boot starts every installed worker, as before. With 0 the unit is installed and started now but
# disabled, so a boot starts none of them: set it under a host agent, which starts and stops workers
# from the control plane's wanted state (#796). Every re-install applies the value it is given, so a
# unit an earlier install enabled is disabled by a re-install with 0. An empty value is refused.
#
# SBX_SHARED (host failover spec §3; unset by default, the feature off): a directory on storage every
# host of the deployment mounts (CephFS). Set, a worker install puts the workspace root there,
# SH_WORKSPACE_ROOT=$SBX_SHARED/workspaces/<id>, with SH_WORKSPACE_SHARED=1 (the worker's shared mode);
# the jail (SH_CHROOT_BASE) and the snapshots (SH_SNAPSHOT_DIR) stay under the local SBX_SRV, so their
# hardlinks keep working. It must be an existing directory, else the install is refused before
# anything is written. Unset, the worker env is exactly as before. Only a worker with a worker token
# (--agent, the host agent's install) takes it: an operator's bundle carries a static SANDBOX_TOKEN,
# and a worker in shared mode serves only after an epoch-checked attach, which a static token never
# gets, so that install is refused (plan 5 D12): install it without SBX_SHARED, or as a store build.
#
# The shared root's start gate (host failover §6.7, plan 4b D8): a worker in shared mode also gets the
# drop-in sbx-worker@<id>.service.d/shared.conf, `ExecCondition=/usr/bin/test -e /run/sbx/shared/ok`
# and `RestartPreventExitStatus=76` (write_gate_dropin): its unit starts only while the gate the host
# agent's sbx-shared-root.sh opens (once the shared root probes healthy) is open, systemd's own
# auto-restart included, and systemd never restarts a worker whose fence left the storage in doubt
# (exit 76; its recovery reopens the gate, and the agent starts it again). A skipped start is
# neither a failure nor a restart. --host-agent adds it to the shared workers installed before it. A
# shared worker needs the host's recovery, which --host-agent installs in one go:
# $SBX_LIBEXEC_DIR/sbx-shared-root.sh and its units sbx-shared-recover.path and .service. Without them
# the install is refused before anything is written (final review I1): nothing would ever open the
# gate, and a fence's cut of the host's mount, which the worker makes only on an armed host, would
# have no recovery behind it. Install the host agent first, then the worker. The drop-in is the
# manifest's `file <path>`, removed with the worker.
#
# Upgrades of the worker binary (SBX_WORKER_BIN, one for all the host's workers): on a host with
# shared workers, stop every shared worker, then start them all on the new binary; never roll them
# one at a time. A new worker's fence cuts the host's one shared mount, and an older peer beside it
# does not read the gate after its fsyncs, so it could report done an Exec the cut dropped. A shared
# install warns, and restarts nothing else, when another shared worker on this host still runs a
# build other than SBX_WORKER_BIN (its /proc/<MainPID>/exe is not that file; SBX_PROC_DIR, default
# /proc, is a test seam). With the gate closed (no
# $SBX_SHARED_STATE/ok; SBX_SHARED_STATE, default /run/sbx/shared, is a test seam), systemd skips the
# restart, so the install does not wait for an attach (it says so): the agent's first wanted run after
# the gate opens starts the worker.
#
# --janitor takes deploy/sbx/.generated/janitor (janitor.env, janitor.token [+ api-ca.crt]) and
# installs the host janitor (spec §8.3): $SBX_LIBEXEC_DIR/sbx-janitor.sh, $SBX_ENV_DIR/janitor.env
# and janitor.token (0600), sbx-janitor.service and .timer (enabled). Its files are their own
# manifest kind, `janitor <path>`, so uninstalling the last worker leaves the janitor running (it
# still has workspaces to free); --uninstall-janitor removes exactly them.
#
# --host-agent (#1143) sets a KVM host up as a template build host: it takes the host bundle
# deploy/sbx/.generated/host-agent/<host id> (host-agent.env, host-agent.token [+ api-ca.crt]
# [+ worker-defaults.env, relay-ca.crt with template auto-install on]) and installs the template host
# agent (the runbook's "The template host agent"). First it checks every prerequisite and names all the
# missing ones in one refusal, before anything is written: SBX_KVM_DEV (default /dev/kvm); podman, go,
# firecracker, jailer, jq, curl and flock on the unit's PATH (SBX_UNIT_PATH, default systemd's,
# /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin: build-snapshot.sh runs `go build`, and a
# go only on an operator's shell PATH, /usr/local/go/bin say, is not on the unit's); the guest kernel
# (--kernel, needed on the first install; a re-run keeps the installed one); the moca checkout the agent
# builds from (--src, default $SBX_SRV/src: its template-build.sh, install-host.sh and
# remote-worker/cmd/guest-agent); and with SBX_AGENT_INSTALL=1, SBX_WORKER_BIN and
# $SBX_BIN_DIR/moca-egress, which the workers it installs run. Then it writes $SBX_ENV_DIR/host-agent.env
# (0600): the bundle's five lines (BUILD_VM_MEMORY_BOUND among them, #1320), SBX_KERNEL,
# SBX_API_CA_FILE (with api-ca.crt, installed as
# host-agent-api-ca.crt), SBX_TEMPLATE_BUILD and SBX_INSTALL_HOST (from --src), followed by the lines of
# an existing file with any other key, so an operator's own settings (SBX_DISK_FLOOR_GB, SBX_REGISTRY,
# GOFLAGS, ...) survive a re-run; host-agent.token (0600); worker-defaults.env and relay-ca.crt into
# $SBX_ENV_DIR/host-agent (0700; each removed when the bundle has none); host-agent.sh as
# $SBX_LIBEXEC_DIR/sbx-host-agent.sh; the four units (sbx-host-agent.service and .timer,
# sbx-host-agent-wanted.service and .timer) with this host's paths; the shared root's recovery
# (host failover §6.7): shared-root.sh as $SBX_LIBEXEC_DIR/sbx-shared-root.sh and its two units,
# sbx-shared-recover.path and .service, and the stopped-worker watch, sbx-shared-watch.service (plan 4c
# D11); migrate-workspaces.sh as $SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh (the migration's move, plan
# 5 D12); and $SBX_SRV/go and $SBX_SRV/home
# (0700) for the unit's Go caches. It enables both timers and the recovery's path unit (which fires
# only when a worker files a recovery request), enables and restarts the watch when host-agent.env
# sets SBX_SHARED (and disables it when it does not), then runs the agent's check
# (host-agent.sh --check: it writes nothing but a trial scope) and exits 1 when that finds the
# host not ready yet (the install itself is done;
# fix what the check names and run it again). Its files are the manifest kind `host-agent <path>`;
# --uninstall-host-agent disables the timers, the path unit and the watch and removes exactly them. The agent's state under $SBX_SRV
# (snapshots, records, logs, the Go caches) and any worker it installed are left in place.
#
# Snapshot read-ahead: a worker install also sets the kernel read-ahead of the block device holding
# $SBX_SRV to SBX_READ_AHEAD_KB (default 512; 0 leaves the device alone), so a cold start reads its
# snapshot's memory file in larger requests. A sysfs write does not survive a reboot, so it installs
# $SBX_LIBEXEC_DIR/sbx-read-ahead.sh (which finds the device by path at every run) and the oneshot
# sbx-read-ahead.service (enabled, whatever SBX_WORKER_AT_BOOT says; the workers are ordered after
# it), then runs the script once. The device's value before the first install is kept in
# $SBX_ENV_DIR/read-ahead.orig; the last worker's uninstall (or a re-run with SBX_READ_AHEAD_KB=0)
# writes it back and removes the three files, the manifest kind `readahead <path>`. A $SBX_SRV on no
# block device (tmpfs, overlay), or a value the device does not take, is a warning, never a failed
# install. The setting is device-wide: everything else on that device reads ahead as much.
#
# Host sampler (#857, R2): a worker install also installs $SBX_LIBEXEC_DIR/sbx-sampler.sh
# (deploy/sbx/sampler.sh), sbx-sampler.service and sbx-sampler.timer, and enables the timer, which
# writes one JSON line of the host's load, sbx.slice's and each worker's to the journal every
# SBX_SAMPLER_INTERVAL_S seconds (default 15; 5-3600; 0 installs none and removes one an earlier
# install left). It rides on the worker install, not a flag of its own like --janitor: it needs no
# bundle and no secret, and it measures the workers, so every host that has one samples from its
# first install on, with no step to forget. Its three files are the manifest kind
# `sampler <path>`: shared, like the template unit, so the last worker's plain --uninstall removes
# them and --keep-shared keeps them (a host agent's retire of one build never stops the sampling).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${SBX_UNIT_DIR:=/etc/systemd/system}"
: "${SBX_ENV_DIR:=/etc/sbx}"
: "${SBX_SRV:=/srv/sbx}"
: "${SBX_LIBEXEC_DIR:=/usr/local/libexec}"
: "${SBX_ATTACH_TIMEOUT:=120}"
: "${SBX_ATTACH_SETTLE:=5}"
: "${SBX_BIN_DIR:=/usr/local/bin}"
# --host-agent: the PATH the agent's units run with (systemd's default; the tools must be on it) and
# the KVM device a build needs. Overridable for tests.
: "${SBX_UNIT_PATH:=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"
: "${SBX_KVM_DEV:=/dev/kvm}"
# Only an unset value defaults (no colon): an explicit empty one is refused in main, not read as 1.
: "${SBX_WORKER_AT_BOOT=1}"
# The worker binary the template unit runs: SBX0's own build, never deploy/microvm's /usr/local/bin
# one (see the header).
: "${SBX_WORKER_BIN:=/usr/local/libexec/sbx/microvm-worker}"
# KiB, 0..16384; 0 leaves the device unchanged (and removes the unit a previous install left).
: "${SBX_READ_AHEAD_KB:=512}"
# Seconds between host samples, 5..3600; 0 installs no sampler (and removes the one a previous
# install left).
: "${SBX_SAMPLER_INTERVAL_S:=15}"
# The shared workspace directory (see the header); empty is unset.
: "${SBX_SHARED:=}"
# moca-egress's control socket: the path inside the unit is fixed (RuntimeDirectory=moca-egress); the
# override exists for tests only. The wait is as setup-microvm.sh's.
: "${MOCA_EGRESS_SOCKET:=/run/moca-egress/control.sock}"
: "${MOCA_EGRESS_READY_TIMEOUT:=30}"
# LEGACY_EGRESS_ALLOW is the GitHub-only default from before egress-allow.env existed: the
# fallback for a copy of this script without the file (default_egress_allow warns when it is
# used), and, in remove_egress, a seed an older script wrote still counts as unedited.
LEGACY_EGRESS_ALLOW='api.github.com,github.com,codeload.github.com,objects.githubusercontent.com'
# The default guest-egress allowlist: the MOCA_EGRESS_ALLOW= line of egress-allow.env beside this
# script (a systemd EnvironmentFile, so comments are allowed), resolved lazily from egress_seed.
default_egress_allow() {
  local v
  v="$(sed -n 's/^MOCA_EGRESS_ALLOW=//p' "$SCRIPT_DIR/egress-allow.env" 2>/dev/null | tail -1)" || v=''
  if [[ -n "$v" ]]; then
    printf '%s\n' "$v"
  else
    printf 'deploy/sbx/install-host.sh: no MOCA_EGRESS_ALLOW line in %s; falling back to the GitHub hosts\n' \
      "$SCRIPT_DIR/egress-allow.env" >&2
    printf '%s\n' "$LEGACY_EGRESS_ALLOW"
  fi
}
# A bundle from deploy/sbx/setup.sh carries SH_WORKSPACE_IDLE (the maximum idle lifetime plus two
# days, idle-lifetime spec §6.2), SH_WORKSPACE_IMAGE_MB and SH_LEASE_IDLE_CEILING_S (the control plane's
# SH_SANDBOX_IDLE_CEILING_S, lease-mode spec §8.1). A bundle without the idle predates that rule and
# is refused; the idle ceiling defaults to microvm-worker's own, which is also setup.sh's (a bundle
# from before the lease policy came from a control plane on the same 1800 s).
# The worker's SH_WORKSPACE_IMAGE_MB is NOT the bundle's: it is the snapshot's workspace drive. A
# restored Firecracker guest keeps the drive size its vmstate recorded and cannot mount a larger image
# (#907), so the drive is a per-build property: build-snapshot.sh --workspace-mb sizes it and records it
# as workspace_mb in manifest.json. A snapshot built before that has no field and the fixed 2 GiB drive
# of the time, LEGACY_WORKSPACE_MB (snapshot_workspace).
LEGACY_WORKSPACE_MB=2048
# The range build-snapshot.sh's --workspace-mb accepts (its WORKSPACE_MB_MIN/MAX): a manifest outside it
# was not written by build-snapshot.sh, and would have the worker create an image of any size.
WORKSPACE_MB_MIN=256 WORKSPACE_MB_MAX=65536
DEFAULT_IDLE_CEILING_S=1800
# SH_LEASE_CACHE_DROP_S (#1011): microvm-worker's default, for a bundle from before setup.sh wrote it.
DEFAULT_CACHE_DROP_S=30
# SH_LEASE_CACHE_DROP_CEILING_S: microvm-worker's default, for a bundle from before setup.sh wrote it.
DEFAULT_CACHE_DROP_CEILING_S=1800
# SH_LEASE_FPR_ORDER (#1349): microvm-worker's default, for a bundle from before setup.sh wrote it.
DEFAULT_FPR_ORDER=4
# SH_LEASE_HINTS: microvm-worker's default, for a bundle without the line (setup.sh writes none for off).
DEFAULT_LEASE_HINTS=off
# microvm-worker's maxEnvSeconds: the largest whole seconds whose Duration does not overflow.
MAX_ENV_SECONDS=9223372036
DEFAULT_BUDGET_MB=8192
# The unit's own values (sbx-worker@.service: SH_STANDBY_DEPTH, SH_MEMORY_RESERVE_MB) and the VMM's
# fixed per-VM cost outside guest RAM (vmpool.DefaultVMOverheadBytes), for check_snapshot_ram.
STANDBY_DEPTH=2 MEMORY_RESERVE_MB=1024 VM_OVERHEAD_MB=32

log() { printf '==> %s\n' "$*"; }
# DIE_SAID: set once die has printed its reason, so agent_rollback knows whether to print one.
DIE_SAID=''
die() { echo "deploy/sbx/install-host.sh: $*" >&2; DIE_SAID=1; exit 1; }

# valid_lease_timing and LEASE_TIMING_RULE, shared with setup.sh.
[[ -f "$SCRIPT_DIR/lease-timing.sh" ]] ||
  die "no $SCRIPT_DIR/lease-timing.sh beside this script: copy deploy/sbx whole"
# shellcheck source=deploy/sbx/lease-timing.sh
. "$SCRIPT_DIR/lease-timing.sh"

env_value() { (grep -E "^$1=" "$2" 2>/dev/null || true) | tail -1 | cut -d= -f2-; }

BUNDLE='' SNAPSHOT='' BUDGET_MB="$DEFAULT_BUDGET_MB" BUDGET_GIVEN='' FORCE='' UNINSTALL='' KEEP_SHARED='' JANITOR='' UNINSTALL_JANITOR='' NO_EGRESS='' EGRESS_BUNDLE='' UNINSTALL_EGRESS='' EGRESS_CA_OUT=''
AGENT_DIR='' TOKEN_FILE='' NO_WAIT='' AGENT_ENABLED='' AGENT_ROLLBACK_ID=''
HOST_AGENT='' UNINSTALL_HOST_AGENT='' KERNEL='' AGENT_SRC=''
parse_args() {
  while (($#)); do
    case "$1" in
    --snapshot) [[ $# -ge 2 ]] || die '--snapshot needs a value'; SNAPSHOT="$2"; shift 2 ;;
    --budget-mb) [[ $# -ge 2 ]] || die '--budget-mb needs a value'; BUDGET_MB="$2" BUDGET_GIVEN=1; shift 2 ;;
    --uninstall) [[ $# -ge 2 ]] || die '--uninstall needs a worker id'; UNINSTALL="$2"; shift 2 ;;
    --keep-shared) KEEP_SHARED=1; shift ;;
    --janitor) [[ $# -ge 2 ]] || die '--janitor needs the janitor bundle directory'; JANITOR="$2"; shift 2 ;;
    --uninstall-janitor) UNINSTALL_JANITOR=1; shift ;;
    --no-egress) NO_EGRESS=1; shift ;;
    --force) FORCE=1; shift ;;
    --egress) [[ $# -ge 2 ]] || die '--egress needs the egress bundle directory'; EGRESS_BUNDLE="$2"; shift 2 ;;
    --uninstall-egress) UNINSTALL_EGRESS=1; shift ;;
    --egress-ca-out) EGRESS_CA_OUT=1; shift ;;
    --agent) [[ $# -ge 2 && -n "$2" ]] || die '--agent needs the host bundle directory'; AGENT_DIR="$2"; shift 2 ;;
    --token-file) [[ $# -ge 2 && -n "$2" ]] || die '--token-file needs a path'; TOKEN_FILE="$2"; shift 2 ;;
    --no-wait) NO_WAIT=1; shift ;;
    --host-agent) [[ $# -ge 2 && -n "$2" ]] || die '--host-agent needs the host bundle directory'; HOST_AGENT="$2"; shift 2 ;;
    --uninstall-host-agent) UNINSTALL_HOST_AGENT=1; shift ;;
    --kernel) [[ $# -ge 2 && -n "$2" ]] || die '--kernel needs the guest kernel file'; KERNEL="$2"; shift 2 ;;
    --src) [[ $# -ge 2 && -n "$2" ]] || die '--src needs the moca checkout directory'; AGENT_SRC="$2"; shift 2 ;;
    -*) die "unknown flag: $1" ;;
    *) [[ -z "$BUNDLE" ]] || die 'one bundle directory at a time'; BUNDLE="$1"; shift ;;
    esac
  done
}

# valid_id ID: a worker id. `probe` is reserved: its slice, sbx.slice/sbx-probe.slice, is the host agent's
# copy probe's (microvm-worker -probe-restore), which a worker of that id would share; said on stderr.
valid_id() {
  [[ "$1" != probe ]] || { echo "deploy/sbx/install-host.sh: the worker id probe is reserved: sbx.slice/sbx-probe.slice is the host agent's copy probe slice" >&2; return 1; }
  [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*$ && "$1" != DIR ]]
}

record() { mkdir -p "$SBX_ENV_DIR"; touch "$SBX_ENV_DIR/manifest"; grep -qxF "$1" "$SBX_ENV_DIR/manifest" || echo "$1" >>"$SBX_ENV_DIR/manifest"; }

# write_gate_dropin ID: the shared root's start gate for worker ID (see the header), recorded. Its
# ExecCondition is what gates, not a ConditionPathExists=: systemd re-runs ExecCondition= on every
# start, its own auto-restart included, while a unit whose restart is queued counts as activating and
# skips its Condition= lines (systemd v254+), so a worker that exits 75 or crashes behind a closed
# gate would be back 5 s later. An ExecCondition that exits 1 skips the start: the unit is inactive,
# neither failed nor restarted. The skip does charge StartLimitBurst (systemd tests the start limit
# before ExecCondition runs), so a worker whose start is tried behind a closed gate 5 times in 300 s
# lands in start-limit-hit; the agent never tries one while it reads the gate closed (gate_holds).
# /usr/bin/test is coreutils' (the units name every binary by its absolute path).
write_gate_dropin() {
  local d="$SBX_UNIT_DIR/sbx-worker@$1.service.d"
  install -d -m 0755 "$d"
  printf '[Service]\nExecCondition=/usr/bin/test -e /run/sbx/shared/ok\nRestartPreventExitStatus=76\n' >"$d/shared.conf"
  chmod 0644 "$d/shared.conf"
  record "file $d/shared.conf"
}

# jail_dir ID -> the worker's jailer --chroot-base-dir. Keyed by a 12-hex digest of the id, not
# the id: a Unix socket path holds at most 107 bytes, the VM's API socket is
# <base>/firecracker/vm-<up to 20 digits>/root/run/firecracker.socket (64 bytes after the base), and a
# worker id can be 52 (sbx_ + a 31-character template + _ + 12 hex). With the id, a long template's
# worker failed every restore from vm-10 on. The digest keeps two workers apart.
jail_dir() {
  local h
  h="$(printf '%s' "$1" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-12)"
  printf '%s/jail/j%s' "$SBX_SRV" "$h"
}

# remove_legacy_jail ID: before jail_dir, a worker's jail was $SBX_SRV/jail/<id>. A reinstall or an
# uninstall removes that worker's own old jail, only that exact path, once the worker that used it is
# stopped: it holds the jailer's per-VM chroots, whose snapshot and workspace files are hard links
# (the files themselves stay). An id shaped like a new jail's name (j + 12 hex) could name another
# worker's jail, so that one is left, and so is a symlink.
remove_legacy_jail() {
  local old="$SBX_SRV/jail/$1"
  [[ -d "$old" && ! -L "$old" ]] || return 0
  if [[ "$1" =~ ^j[0-9a-f]{12}$ ]]; then
    log "left in place: $old (named like a current jail; remove it by hand if it is $1's old one)"
    return 0
  fi
  rm -rf -- "$old"
  log "removed $old (this worker's jail from before the jail path was keyed by a digest of the id)"
}

# check_jail_path ID: the worst-case API socket path under the worker's jail fits a Unix socket
# (microvm-worker refuses at start otherwise; here it is refused before anything is written).
check_jail_path() {
  local longest
  longest="$(jail_dir "$1")/firecracker/vm-99999999999999999999/root/run/firecracker.socket"
  ((${#longest} < 108)) ||
    die "the worker's jail path is too long for a Unix socket (${#longest} bytes: $longest); set a shorter SBX_SRV"
}

sha256_of() { # sha256_of FILE -> its hex digest
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# The moca-egress.service this script installs: the P4 unit with this host's env file and without its
# comments (they name the P6 paths).
egress_unit_text() {
  sed -e '/^#/d' -e "s#^EnvironmentFile=.*#EnvironmentFile=$SBX_ENV_DIR/moca-egress.env#" "$SCRIPT_DIR/../microvm/moca-egress.service"
}

# egress_unit_is_ours UNIT [RECORDED_SHA256]: a unit counts as this script's only while its content is
# what the script wrote. deploy/microvm/setup-microvm.sh (the P6 installer) overwrites the same path
# with its own copy, which must then be left alone. With a recorded digest the unit is ours iff it still
# hashes to it; a manifest from before digests were recorded falls back to the text we generate now.
egress_unit_is_ours() {
  [[ -f "$1" ]] || return 1
  if [[ -n "${2:-}" ]]; then [[ "$(sha256_of "$1")" == "$2" ]]; else egress_unit_text | cmp -s - "$1"; fi
}

# egress_claimed KIND PATH: the manifest has an `egress KIND PATH [SHA256]` line for it.
egress_claimed() {
  [[ -f "$SBX_ENV_DIR/manifest" ]] &&
    awk -v k="$1" -v p="$2" '$1 == "egress" && $2 == k && $3 == p { f = 1 } END { exit !f }' "$SBX_ENV_DIR/manifest"
}
# egress_recorded_hash KIND PATH -> the SHA256 on that line, or nothing (a manifest from before digests).
egress_recorded_hash() {
  [[ -f "$SBX_ENV_DIR/manifest" ]] || return 0
  awk -v k="$1" -v p="$2" '$1 == "egress" && $2 == k && $3 == p { print $4; exit }' "$SBX_ENV_DIR/manifest"
}
# egress_forget KIND PATH: drop that line, whatever digest it carries.
egress_forget() {
  [[ -f "$SBX_ENV_DIR/manifest" ]] || return 0
  awk -v k="$1" -v p="$2" '!($1 == "egress" && $2 == k && $3 == p)' "$SBX_ENV_DIR/manifest" >"$SBX_ENV_DIR/manifest.new"
  mv "$SBX_ENV_DIR/manifest.new" "$SBX_ENV_DIR/manifest"
}

# egress_seed: what a fresh moca-egress.env is seeded with. MOCA_EGRESS_ALLOW from the
# environment wins, then DEFAULT_EGRESS_ALLOW, then default_egress_allow (the file, or the
# legacy GitHub hosts with a warning). Resolved here, lazily, so that warning prints only
# when the default is actually consumed: a --no-egress run, or one with MOCA_EGRESS_ALLOW
# exported, never seeds and so never warns.
egress_seed() { printf 'MOCA_EGRESS_ALLOW=%s\n' "${MOCA_EGRESS_ALLOW:-${DEFAULT_EGRESS_ALLOW:-$(default_egress_allow)}}"; }

# wait_egress_ready: the worker's startup probe Registers over moca-egress's control socket, so a
# moca-egress that exits at boot (a bad moca-egress.env) would otherwise surface much later, as the
# worker failing to attach. The unit is Type=notify, so a successful start already means the socket is
# bound; this wait is the belt to that, and it is what names moca-egress when it did not come up.
wait_egress_ready() { # wait_egress_ready ENV_FILE: the env file the ACTIVE unit reads, for the hint
  local envfile="$1" deadline=$((SECONDS + MOCA_EGRESS_READY_TIMEOUT))
  until [[ -S "$MOCA_EGRESS_SOCKET" ]]; do
    if ((SECONDS >= deadline)); then
      die "moca-egress did not bind $MOCA_EGRESS_SOCKET within ${MOCA_EGRESS_READY_TIMEOUT}s; the reason is in: journalctl -u moca-egress (often a bad $envfile). Fix it and re-run"
    fi
    sleep 1
  done
}

# install_egress: see the header for the rules. Runs before install_units and before any systemctl.
install_egress() {
  local unit="$SBX_UNIT_DIR/moca-egress.service" env="$SBX_ENV_DIR/moca-egress.env" tmp changed=0 hint reuse=1
  [[ -x "$SBX_BIN_DIR/moca-egress" ]] ||
    die "no $SBX_BIN_DIR/moca-egress: build it with CGO_ENABLED=0 go build -o /usr/local/bin/moca-egress ./remote-worker/cmd/moca-egress (or pass --no-egress to install the worker without guest egress)"
  if [[ -e "$unit" ]]; then
    if egress_claimed unit "$unit"; then
      if egress_unit_is_ours "$unit" "$(egress_recorded_hash unit "$unit")"; then
        reuse=0
      else
        log "moca-egress.service was changed by another install; reusing it"
        egress_forget unit "$unit"
      fi
    fi
  else
    reuse=0
  fi
  if ((reuse)); then
    local foreign_env
    log "reusing the existing moca-egress.service (not installed by this script)"
    systemctl is-active --quiet moca-egress.service ||
      die "the existing moca-egress.service (not installed by this script) is not running: start it or fix the install that owns it (journalctl -u moca-egress)"
    foreign_env="$(sed -n 's/^EnvironmentFile=-\{0,1\}//p' "$unit" | head -1)"
    wait_egress_ready "${foreign_env:-its EnvironmentFile}"
    return 0
  fi
  install -d -m 0755 "$SBX_UNIT_DIR"
  install -d -m 0700 "$SBX_ENV_DIR"
  # Every exit after the mktemp removes the file: under `set -e` a bare failing step would end the
  # script with the temp file left behind.
  tmp="$(mktemp)"
  egress_unit_text >"$tmp" ||
    { rm -f "$tmp"; die "cannot read the moca-egress unit source $SCRIPT_DIR/../microvm/moca-egress.service: install-host.sh runs from a full checkout"; }
  if ! cmp -s "$tmp" "$unit" 2>/dev/null; then
    install -m 0644 "$tmp" "$unit" || { rm -f "$tmp"; die "cannot install $unit"; }
    changed=1
  fi
  rm -f "$tmp"
  egress_forget unit "$unit"
  record "egress unit $unit $(sha256_of "$unit")"
  if [[ ! -e "$env" ]]; then
    (umask 022 && egress_seed >"$env")
    chmod 0644 "$env"
    changed=1
    egress_forget file "$env"
    record "egress file $env $(sha256_of "$env")"
  else
    # An env file already there is recorded only if nothing is: with no digest, uninstall falls back to
    # comparing it with the seed.
    egress_claimed file "$env" || record "egress file $env"
  fi
  systemctl daemon-reload
  systemctl enable moca-egress.service
  # A Type=notify start that exits or times out before READY=1 -- a bad moca-egress.env -- makes
  # systemctl itself fail, so it gets the same hint as a socket that never appears.
  hint="the reason is in: journalctl -u moca-egress (often a bad $env). Fix it and re-run"
  if ((changed)); then
    systemctl reset-failed moca-egress.service || true
    systemctl restart moca-egress.service || die "moca-egress failed to start; $hint"
  elif ! systemctl is-active --quiet moca-egress.service; then
    systemctl reset-failed moca-egress.service || true
    systemctl start moca-egress.service || die "moca-egress failed to start; $hint"
  fi
  wait_egress_ready "$env"
}

# ---- credential injection (spec §6.2) ----
EGRESS_CRED_DIR() { printf '%s/egress' "$SBX_ENV_DIR"; }
egress_dropin() { printf '%s/moca-egress.service.d/sbx-credentials.conf' "$SBX_UNIT_DIR"; }

# ca_fingerprint CRT -> the hex sha256 of the certificate's DER form, as build-snapshot.sh records it.
ca_fingerprint() {
  local der
  der="$(mktemp)"
  openssl x509 -in "$1" -outform DER >"$der" || { rm -f "$der"; die "cannot read the certificate $1"; }
  sha256_of "$der" || { rm -f "$der"; die "cannot hash the certificate $1"; }
  rm -f "$der"
}

# ensure_host_ca: generate the interception CA once; a re-run (or --egress-ca-out) keeps it.
ensure_host_ca() {
  local d crt key
  d="$(EGRESS_CRED_DIR)" crt="$d/ca.crt" key="$d/ca.key"
  command -v openssl >/dev/null || die 'needs openssl on PATH to generate the host CA'
  install -d -m 0700 "$SBX_ENV_DIR" "$d"
  if [[ -s "$crt" && -s "$key" ]]; then
    chmod 0644 "$crt"; chmod 0600 "$key"
  else
    (
      umask 077
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
        -subj "/CN=moca-egress $(hostname)" -addext basicConstraints=critical,CA:TRUE,pathlen:0 \
        -addext keyUsage=critical,keyCertSign -keyout "$key" -out "$crt" >/dev/null 2>&1
    ) || die "could not generate the host CA in $d"
    chmod 0644 "$crt"; chmod 0600 "$key"
    log "generated the host interception CA $crt (kept across re-runs; rebuild the snapshot with it)" >&2
  fi
  record "egress credential $crt"
  record "egress credential $key"
}

# snapshot_ca_fingerprint IMAGE -> the egress_ca_sha256 recorded in the snapshot's manifest.json, or nothing.
snapshot_ca_fingerprint() {
  local m="$SBX_SRV/snapshots/$1/manifest.json"
  [[ -f "$m" ]] || return 0
  sed -n 's/.*"egress_ca_sha256"[[:space:]]*:[[:space:]]*"sha256:\([0-9a-f]\{64\}\)".*/\1/p' "$m" | head -1
}

# snapshot_guest_ram_mb IMAGE -> the guest_ram_mb recorded in the snapshot's manifest.json, or nothing.
snapshot_guest_ram_mb() {
  local m="$SBX_SRV/snapshots/$1/manifest.json"
  [[ -f "$m" ]] || return 0
  sed -n 's/.*"guest_ram_mb"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$m" | head -1
}

# The guest RAM is the snapshot's, not a setting: the memfile IS the guest's RAM image, and the worker
# sizes admission and each VM's cgroup by SH_GUEST_RAM_MB (the unit's 256 otherwise), which nothing
# checks against the snapshot. And the budget must hold one session: the VM it runs on plus its
# standbys (SH_STANDBY_DEPTH), each the guest RAM plus the VMM's fixed overhead
# (vmpool.DefaultVMOverheadBytes), over the unit's SH_MEMORY_RESERVE_MB. Without --budget-mb, a
# default too small for that is raised to it, saying so; an explicit --budget-mb is never raised.
check_snapshot_ram() {
  local m="$SBX_SRV/snapshots/$SNAPSHOT/manifest.json" need
  W_GUEST_MB="$(snapshot_guest_ram_mb "$SNAPSHOT")"
  [[ "$W_GUEST_MB" =~ ^[1-9][0-9]*$ ]] ||
    die "snapshot $SNAPSHOT has no guest_ram_mb in $m: rebuild it with deploy/microvm/build-snapshot.sh"
  need=$(((W_GUEST_MB + VM_OVERHEAD_MB) * (1 + STANDBY_DEPTH) + MEMORY_RESERVE_MB))
  if [[ -z "$BUDGET_GIVEN" ]] && ((BUDGET_MB < need)); then
    BUDGET_MB=$need
    log "--budget-mb not given: using $need MiB, the minimum for one session of guest $W_GUEST_MB MiB (default $DEFAULT_BUDGET_MB)"
  fi
  ((BUDGET_MB >= need)) ||
    die "--budget-mb $BUDGET_MB cannot hold one session of snapshot $SNAPSHOT (guest $W_GUEST_MB MiB): it needs at least $need MiB ((guest + $VM_OVERHEAD_MB) x (1 + $STANDBY_DEPTH standbys) + the $MEMORY_RESERVE_MB reserve)"
}

# snapshot_workspace_mb IMAGE -> the workspace_mb recorded in the snapshot's manifest.json, the raw
# value (not only digits, so a malformed one is refused rather than read as absent), or nothing.
snapshot_workspace_mb() {
  local m="$SBX_SRV/snapshots/$1/manifest.json"
  [[ -f "$m" ]] || return 0
  sed -n 's/.*"workspace_mb"[[:space:]]*:[[:space:]]*\([^,}[:space:]]*\).*/\1/p' "$m" | head -1
}

# snapshot_workspace ENV: sets W_IMAGE_MB, the worker's SH_WORKSPACE_IMAGE_MB, to the snapshot's
# workspace drive, workspace_mb in its manifest.json, or LEGACY_WORKSPACE_MB for a snapshot built before
# build-snapshot.sh recorded it. The image IS the drive the snapshot's guest sees, so the snapshot
# decides, never the bundle: a larger image is never mounted by a restored guest (the worker's startup
# probe fails, 'mount /workspace exited 32', and it never attaches, #907). A bundle's own
# SH_WORKSPACE_IMAGE_MB (setup.sh's deployment-wide SBX_WORKSPACE_IMAGE_MB) is ignored, saying so once
# when it differs.
snapshot_workspace() {
  local m="$SBX_SRV/snapshots/$SNAPSHOT/manifest.json" ws from bundle_mb
  ws="$(snapshot_workspace_mb "$SNAPSHOT")"
  from='workspace_mb in its manifest.json'
  if [[ -z "$ws" ]]; then
    ws=$LEGACY_WORKSPACE_MB
    from="the drive of a snapshot built before build-snapshot.sh recorded workspace_mb"
  fi
  [[ "$ws" =~ ^[1-9][0-9]{0,8}$ ]] ||
    die "snapshot $SNAPSHOT's workspace_mb in $m is not a whole number of MiB: rebuild it with deploy/microvm/build-snapshot.sh"
  ((ws >= WORKSPACE_MB_MIN && ws <= WORKSPACE_MB_MAX)) ||
    die "snapshot $SNAPSHOT's workspace_mb in $m ($ws) is outside build-snapshot.sh's $WORKSPACE_MB_MIN-$WORKSPACE_MB_MAX MiB: rebuild it with deploy/microvm/build-snapshot.sh"
  bundle_mb="$(env_value SH_WORKSPACE_IMAGE_MB "$1")"
  [[ -z "$bundle_mb" || "$bundle_mb" == "$ws" ]] ||
    log "SH_WORKSPACE_IMAGE_MB in $1 ($bundle_mb) is not used: the worker's workspace image is snapshot $SNAPSHOT's $ws MiB workspace drive ($from; a restored guest cannot mount a larger image, #907); build-snapshot.sh --workspace-mb sets it per snapshot"
  W_IMAGE_MB=$ws
}

# check_snapshot_ca: with credentials on (the drop-in exists) the snapshot must trust this host's CA.
# Not for --no-egress: that worker's guest has no network, so it never meets the CA, and a snapshot
# built for no egress cannot carry it (template-build.sh refuses --egress-ca for a spec without egress).
check_snapshot_ca() {
  [[ -z "$NO_EGRESS" && -f "$(egress_dropin)" ]] || return 0
  local crt m want got
  crt="$(EGRESS_CRED_DIR)/ca.crt" m="$SBX_SRV/snapshots/$SNAPSHOT/manifest.json"
  want="$([[ -f "$crt" ]] && ca_fingerprint "$crt" || true)"
  got="$(snapshot_ca_fingerprint "$SNAPSHOT")"
  [[ -n "$want" && "$got" == "$want" ]] ||
    die "snapshot $SNAPSHOT does not trust this host's egress CA (egress_ca_sha256 in $m is missing or differs): rebuild it with deploy/microvm/build-snapshot.sh --egress-ca $crt --out $SBX_SRV/snapshots/<new image>"
}

install_egress_credentials() {
  local b="$EGRESS_BUNDLE" url tok line v d unit dropin
  d="$(EGRESS_CRED_DIR)" unit="$SBX_UNIT_DIR/moca-egress.service" dropin="$(egress_dropin)"
  for v in SBX_ENV_DIR SBX_UNIT_DIR; do
    [[ "${!v}" =~ $PLAIN_PATH_RE ]] || die "$v='${!v}' must be a plain absolute path"
  done
  [[ -f "$b/egress.env" && -f "$b/egress.token" ]] ||
    die "no $b/egress.env and egress.token: pass the bundle directory deploy/sbx/setup.sh wrote (egress/)"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == MOCA_EGRESS_CREDENTIALS_URL=* ]] ||
      die "$b/egress.env has a line other than MOCA_EGRESS_CREDENTIALS_URL= (${line%%=*}): re-run deploy/sbx/setup.sh and copy the new bundle"
  done <"$b/egress.env"
  url="$(env_value MOCA_EGRESS_CREDENTIALS_URL "$b/egress.env")"
  [[ "$url" =~ $JANITOR_URL_RE ]] || die "MOCA_EGRESS_CREDENTIALS_URL in $b/egress.env must be https://<api host>"
  tok="$(<"$b/egress.token")"
  [[ "$tok" =~ ^[0-9a-f]{64}$ ]] || die "$b/egress.token is not 64 hex characters: copy the bundle again"
  if [[ -f "$b/api-ca.crt" ]]; then
    grep -q -- '-----BEGIN CERTIFICATE-----' "$b/api-ca.crt" || die "$b/api-ca.crt holds no PEM certificate"
  fi
  # A host with no worker yet (#1130): moca-egress is installed here, as a worker install does, so the
  # CA exists before the first build that needs it. The ownership check below then finds it ours.
  if [[ ! -e "$unit" ]]; then
    log 'no moca-egress.service yet: installing it (no worker needed)'
    install_egress
  fi
  egress_claimed unit "$unit" && egress_unit_is_ours "$unit" "$(egress_recorded_hash unit "$unit")" ||
    die "$unit is the P6-owned moca-egress (this script did not install it): configure its credentials with its own installer; the P6's proxy is not reconfigured from here"

  ensure_host_ca
  (umask 077 && printf '%s' "$tok" >"$d/token")
  chmod 0600 "$d/token"
  record "egress credential $d/token"
  if [[ -f "$b/api-ca.crt" ]]; then
    install -m 0644 "$b/api-ca.crt" "$d/api-ca.crt"
    record "egress credential $d/api-ca.crt"
  else
    rm -f "$d/api-ca.crt"
    egress_forget credential "$d/api-ca.crt"
  fi
  install -d -m 0755 "$SBX_UNIT_DIR/moca-egress.service.d"
  {
    printf '# Installed by deploy/sbx/install-host.sh --egress. LoadCredential= because %s is 0700.\n[Service]\n' "$SBX_ENV_DIR"
    printf 'LoadCredential=egress-token:%s/token\n' "$d"
    printf 'LoadCredential=egress-ca.crt:%s/ca.crt\n' "$d"
    printf 'LoadCredential=egress-ca.key:%s/ca.key\n' "$d"
    [[ ! -f "$d/api-ca.crt" ]] || printf 'LoadCredential=egress-api-ca.crt:%s/api-ca.crt\n' "$d"
    printf 'Environment=MOCA_EGRESS_CREDENTIALS_URL=%s\n' "$url"
  } >"$dropin"
  chmod 0644 "$dropin"
  record "egress credential $dropin"
  systemctl daemon-reload
  systemctl reset-failed moca-egress.service || true
  systemctl restart moca-egress.service || die 'moca-egress failed to start with credentials; the reason is in: journalctl -u moca-egress. Fix it and re-run'
  wait_egress_ready "$SBX_ENV_DIR/moca-egress.env"
  warn_untrusting_workers
  log "moca-egress now injects credentials; build snapshots with: deploy/microvm/build-snapshot.sh --egress-ca $d/ca.crt --out $SBX_SRV/snapshots/<image>"
}

# warn_untrusting_workers: a warning, not a refusal, because an existing host's workers predate the CA.
warn_untrusting_workers() {
  local want f id img got
  want="$(ca_fingerprint "$(EGRESS_CRED_DIR)/ca.crt")"
  for f in "$SBX_ENV_DIR"/workers/*.env; do
    [[ -f "$f" ]] || continue
    id="$(basename "$f" .env)"
    img="$(env_value SH_SNAPSHOT_IMAGE "$f")"
    [[ -n "$img" ]] || continue
    # A --no-egress worker's guest has no network, so it never meets the CA: no warning for it.
    [[ -n "$(env_value MOCA_EGRESS_CONTROL_SOCK "$f")" ]] || continue
    got="$(snapshot_ca_fingerprint "$img")"
    [[ -n "$got" && "$got" == "$want" ]] ||
      printf "WARNING: worker %s runs snapshot %s, which does not trust this host's CA; guests will see TLS failures on intercepted hosts until it is reinstalled on a snapshot built with --egress-ca\n" "$id" "$img" >&2
  done
}

# remove_credential_file PATH: the drop-in, token and api CA go; the host CA stays (snapshots carry it).
# PATH comes from the manifest, which is a file and not proof that the path is this script's: only the
# drop-in and the files directly in the credential directory are ever removed. Anything else (an edited
# or corrupted manifest line) is kept and named, never deleted as root.
remove_credential_file() {
  local d name
  d="$(EGRESS_CRED_DIR)"
  case "$1" in
  "$d/ca.crt" | "$d/ca.key") log "kept for the snapshot: $1 (it was built with this CA)"; return 1 ;;
  "$(egress_dropin)") ;;
  "$d"/*)
    name="${1#"$d"/}"
    if [[ -z "$name" || "$name" == */* || "$name" == . || "$name" == .. ]]; then
      log "kept $1 (not a credential file of this script)"
      return 1
    fi
    ;;
  *) log "kept $1 (not a credential file of this script)"; return 1 ;;
  esac
  rm -f "$1"
  rmdir "$(dirname "$1")" 2>/dev/null || true
  log "removed $1"
}

uninstall_egress_credentials() {
  local unit="$SBX_UNIT_DIR/moca-egress.service" kind path sha
  if [[ -f "$SBX_ENV_DIR/manifest" ]]; then
    while read -r kind path sha; do
      [[ "$kind" == credential && -n "$path" ]] || continue
      if remove_credential_file "$path"; then egress_forget credential "$path"; fi
    done < <(sed -n 's/^egress //p' "$SBX_ENV_DIR/manifest")
  fi
  systemctl daemon-reload
  if egress_claimed unit "$unit" && egress_unit_is_ours "$unit" "$(egress_recorded_hash unit "$unit")" &&
    systemctl is-active --quiet moca-egress.service; then
    systemctl restart moca-egress.service || die 'moca-egress failed to restart; the reason is in: journalctl -u moca-egress'
    wait_egress_ready "$SBX_ENV_DIR/moca-egress.env"
  fi
}

# The template unit, sbx.slice and the unit's ExecStopPost= helper ($SBX_LIBEXEC_DIR/sbx-reap-vms.sh,
# #795: it ends the VMs a stopped worker left in its slice). All three are shared by every worker, so
# all three are `unit` lines: remove_shared_units removes them with the last worker. So is sbx.slice's
# drop-in sbx.slice.d/memory-accounting.conf (#1124): MemoryAccounting=yes for sbx.slice's own cgroup,
# where a template build bounds its own two VMs (deploy/microvm/build-snapshot.sh's build-<pid>-<role>
# cgroups). It does not by itself turn memory on for sbx.slice's children: systemd does that for a
# child unit with memory accounting, a worker's slice or a build's own delegated scope. The slice is
# systemd's and not delegated, so nothing else may write its cgroup.subtree_control, with one
# exception: the host agent's copy probe (microvm-worker -probe-restore) enables memory on the chain
# down to sbx.slice/sbx-probe.slice (a cgroup it makes itself, not a systemd unit), sbx.slice's
# subtree_control included. That write holds: while sbx-probe.slice keeps +memory in its own
# subtree_control (the slice outlives each probe run), the kernel refuses a later daemon-reload's
# removal of memory from sbx.slice (EBUSY). It is safe because it changes no limit and no accounting
# systemd relies on: it only makes memory available in sbx.slice's children, as a worker slice with
# memory accounting already makes systemd do, and a slice holds no processes of its own for the
# no-internal-processes rule to catch. A reload that lands inside the probe's few writes fails that
# probe at its next write, exit 5, which the agent retries.
install_units() {
  install -d -m 0755 "$SBX_UNIT_DIR" "$SBX_LIBEXEC_DIR" "$SBX_UNIT_DIR/sbx.slice.d"
  install -m 0644 "$SCRIPT_DIR/sbx.slice" "$SBX_UNIT_DIR/sbx.slice"
  {
    printf '# Installed by deploy/sbx/install-host.sh (#1124): memory accounting for sbx.slice, where a\n'
    printf "# template build's two VMs each get a memory-bounded cgroup beside the workers' slices.\n"
    printf '[Slice]\nMemoryAccounting=yes\n'
  } >"$SBX_UNIT_DIR/sbx.slice.d/memory-accounting.conf"
  chmod 0644 "$SBX_UNIT_DIR/sbx.slice.d/memory-accounting.conf"
  install -m 0755 "$SCRIPT_DIR/reap-vms.sh" "$SBX_LIBEXEC_DIR/sbx-reap-vms.sh"
  sed -e "s#^EnvironmentFile=/etc/sbx/#EnvironmentFile=$SBX_ENV_DIR/#" \
    -e "s#^ExecStopPost=-/usr/local/libexec/#ExecStopPost=-$SBX_LIBEXEC_DIR/#" \
    -e "s#^ExecStart=/usr/local/bin/microvm-worker\$#ExecStart=$SBX_WORKER_BIN#" "$SCRIPT_DIR/sbx-worker@.service" \
    >"$SBX_UNIT_DIR/sbx-worker@.service"
  chmod 0644 "$SBX_UNIT_DIR/sbx-worker@.service"
  record "unit $SBX_UNIT_DIR/sbx.slice"
  record "unit $SBX_UNIT_DIR/sbx.slice.d/memory-accounting.conf"
  record "unit $SBX_UNIT_DIR/sbx-worker@.service"
  record "unit $SBX_LIBEXEC_DIR/sbx-reap-vms.sh"
}

# ---- snapshot read-ahead (see the header) ----
read_ahead_unit() { printf '%s/sbx-read-ahead.service' "$SBX_UNIT_DIR"; }
read_ahead_orig() { printf '%s/read-ahead.orig' "$SBX_ENV_DIR"; }
read_ahead_helper() { printf '%s/sbx-read-ahead.sh' "$SBX_LIBEXEC_DIR"; }
valid_read_ahead() { [[ "$1" =~ ^(0|[1-9][0-9]{0,4})$ ]] && (($1 <= 16384)); }

# install_read_ahead: after install_units, before the worker starts. Never fails the install.
install_read_ahead() {
  local kb="$SBX_READ_AHEAD_KB" src="$SCRIPT_DIR/sbx-read-ahead.sh" q cur v unit orig helper
  unit="$(read_ahead_unit)" orig="$(read_ahead_orig)" helper="$(read_ahead_helper)"
  if ((kb == 0)); then
    remove_read_ahead
    return 0
  fi
  [[ -f "$src" ]] || { echo "WARNING: no $src beside this script: read-ahead not set" >&2; return 0; }
  for v in SBX_SRV SBX_LIBEXEC_DIR SBX_UNIT_DIR SBX_ENV_DIR; do
    [[ "${!v}" =~ $PLAIN_PATH_RE ]] ||
      { echo "WARNING: $v='${!v}' is not a plain absolute path (it goes into a unit file): read-ahead not set" >&2; return 0; }
  done
  q="$("$BASH" "$src" resolve "$SBX_SRV")" ||
    { echo "WARNING: no block device found under $SBX_SRV: read-ahead not set (SBX_READ_AHEAD_KB=0 silences this)" >&2; return 0; }
  cur="$(cat "$q" 2>/dev/null)" || cur=''
  [[ "$cur" =~ ^[0-9]+$ ]] || { echo "WARNING: cannot read $q: read-ahead not set" >&2; return 0; }
  install -d -m 0700 "$SBX_ENV_DIR"
  install -d -m 0755 "$SBX_LIBEXEC_DIR" "$SBX_UNIT_DIR"
  # The value before the FIRST install: a re-run (with this or another value) keeps it.
  if [[ ! -s "$orig" ]]; then
    (umask 077 && printf '%s\n' "$cur" >"$orig")
  fi
  install -m 0755 "$src" "$helper"
  {
    printf '# Installed by deploy/sbx/install-host.sh: the read-ahead of the device holding %s (SBX0 snapshots).\n' "$SBX_SRV"
    printf '[Unit]\nDescription=SBX0 snapshot read-ahead (%s KiB on the device holding %s)\n' "$kb" "$SBX_SRV"
    printf 'RequiresMountsFor=%s\nBefore=sbx.slice\n\n' "$SBX_SRV"
    printf '[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=%s set %s %s\n\n' "$helper" "$SBX_SRV" "$kb"
    printf '[Install]\nWantedBy=multi-user.target\n'
  } >"$unit"
  chmod 0644 "$unit"
  record "readahead $helper"
  record "readahead $orig"
  record "readahead $unit"
  systemctl daemon-reload
  systemctl enable sbx-read-ahead.service
  "$BASH" "$helper" set "$SBX_SRV" "$kb" || true
}

# remove_read_ahead: write the recorded value back, then remove what the manifest lists as readahead.
# Only that: a host whose manifest is gone keeps whatever is there.
remove_read_ahead() {
  local kind path old helper
  [[ -f "$SBX_ENV_DIR/manifest" ]] && grep -q '^readahead ' "$SBX_ENV_DIR/manifest" || return 0
  helper="$(read_ahead_helper)"
  [[ -f "$helper" ]] || helper="$SCRIPT_DIR/sbx-read-ahead.sh"
  old="$(cat "$(read_ahead_orig)" 2>/dev/null)" || old=''
  if [[ "$old" =~ ^[0-9]{1,5}$ && -f "$helper" ]]; then
    log "restoring the read-ahead of the device holding $SBX_SRV to $old KiB"
    "$BASH" "$helper" set "$SBX_SRV" "$old" || true
  else
    echo "WARNING: no recorded read-ahead to restore; the device keeps its current value until a reboot" >&2
  fi
  # --now: the boot started the oneshot (RemainAfterExit), so a plain disable would leave it loaded
  # and active until the next boot; it has no ExecStop, so stopping it changes no device setting.
  systemctl disable --now sbx-read-ahead.service || true
  while read -r kind path; do
    [[ "$kind" == readahead && -n "$path" ]] || continue
    rm -f "$path"
    drop_manifest_lines -x -e "readahead $path"
    log "removed $path"
  done < <(grep '^readahead ' "$SBX_ENV_DIR/manifest" || true)
  systemctl daemon-reload || true
}

# ---- host sampler (see the header) ----
sampler_files() { # the three files, in the order they are recorded
  printf '%s\n' "$SBX_LIBEXEC_DIR/sbx-sampler.sh" "$SBX_UNIT_DIR/sbx-sampler.service" "$SBX_UNIT_DIR/sbx-sampler.timer"
}
valid_sampler_interval() { [[ "$1" =~ ^(0|[1-9][0-9]{0,3})$ ]] && (($1 == 0 || ($1 >= 5 && $1 <= 3600))); }

# install_sampler: after install_units. Never fails the worker install: a host without its
# samples still serves sandboxes. Every step is best effort: the first that fails (a file write, a
# systemctl call) stops the sampler's install with a WARNING naming it, and the worker install goes
# on. A re-run retries. The worker's own steps are not best effort, so a systemd that cannot
# daemon-reload fails the worker install a few lines later anyway.
install_sampler() {
  local n="$SBX_SAMPLER_INTERVAL_S" v f
  if ((n == 0)); then
    remove_sampler
    return 0
  fi
  for f in sampler.sh sbx-sampler.service sbx-sampler.timer; do
    [[ -f "$SCRIPT_DIR/$f" ]] || { echo "WARNING: no $SCRIPT_DIR/$f beside this script: host sampler not installed" >&2; return 0; }
  done
  for v in SBX_SRV SBX_LIBEXEC_DIR SBX_UNIT_DIR SBX_ENV_DIR; do
    [[ "${!v}" =~ $PLAIN_PATH_RE ]] ||
      { echo "WARNING: $v='${!v}' is not a plain absolute path (it goes into a unit file): host sampler not installed" >&2; return 0; }
  done
  SAMPLER_STEP=''
  if install_sampler_steps "$n"; then
    log "sbx-sampler.timer enabled (every $n s); its samples: journalctl -u sbx-sampler -o cat --since -5min | jq -c 'select(.sampler == \"sample\")'"
  else
    echo "WARNING: the host sampler's install failed at: $SAMPLER_STEP; the worker installs without it (re-run this install to retry; status.sh --host shows the timer's state)" >&2
  fi
  return 0
}

# install_sampler_steps N: the steps, each one's failure returned (set -e does not apply inside a
# function tested by `if`), with SAMPLER_STEP naming the step that failed.
install_sampler_steps() {
  local n="$1" f
  # Recorded first, so an uninstall removes whatever a step that fails later left behind.
  SAMPLER_STEP="record the files in $SBX_ENV_DIR/manifest"
  while read -r f; do record "sampler $f" || return 1; done < <(sampler_files)
  SAMPLER_STEP="install -d $SBX_LIBEXEC_DIR $SBX_UNIT_DIR"
  install -d -m 0755 "$SBX_LIBEXEC_DIR" "$SBX_UNIT_DIR" || return 1
  SAMPLER_STEP="install $SBX_LIBEXEC_DIR/sbx-sampler.sh"
  install -m 0755 "$SCRIPT_DIR/sampler.sh" "$SBX_LIBEXEC_DIR/sbx-sampler.sh" || return 1
  # As the janitor's: the source's comments go (they name the default paths), this host's paths in.
  SAMPLER_STEP="write $SBX_UNIT_DIR/sbx-sampler.service"
  {
    printf '# Installed by deploy/sbx/install-host.sh from deploy/sbx/sbx-sampler.service.\n'
    sed -e '/^#/d' -e "s#/etc/sbx#$SBX_ENV_DIR#g" -e "s#/srv/sbx#$SBX_SRV#g" \
      -e "s#/usr/local/libexec#$SBX_LIBEXEC_DIR#g" "$SCRIPT_DIR/sbx-sampler.service"
  } 2>/dev/null >"$SBX_UNIT_DIR/sbx-sampler.service" || return 1
  SAMPLER_STEP="write $SBX_UNIT_DIR/sbx-sampler.timer"
  {
    printf '# Installed by deploy/sbx/install-host.sh from deploy/sbx/sbx-sampler.timer (every %s s).\n' "$n"
    sed -e '/^#/d' -e "s#^OnUnitActiveSec=.*#OnUnitActiveSec=${n}s#" -e "s#^Description=.*#Description=Sample the SBX0 host every $n seconds#" \
      "$SCRIPT_DIR/sbx-sampler.timer"
  } 2>/dev/null >"$SBX_UNIT_DIR/sbx-sampler.timer" || return 1
  SAMPLER_STEP="chmod the units"
  chmod 0644 "$SBX_UNIT_DIR/sbx-sampler.service" "$SBX_UNIT_DIR/sbx-sampler.timer" || return 1
  SAMPLER_STEP='systemctl daemon-reload'
  systemctl daemon-reload || return 1
  # enable, then restart rather than enable --now: a re-install with another interval must re-arm
  # a timer that is already running.
  SAMPLER_STEP='systemctl enable sbx-sampler.timer'
  systemctl enable sbx-sampler.timer || return 1
  SAMPLER_STEP='systemctl restart sbx-sampler.timer'
  systemctl restart sbx-sampler.timer || return 1
}

# remove_sampler: what the manifest lists as `sampler <path>`; a host whose manifest is gone keeps
# whatever is there, as remove_shared_units does.
remove_sampler() {
  local kind path
  [[ -f "$SBX_ENV_DIR/manifest" ]] && grep -q '^sampler ' "$SBX_ENV_DIR/manifest" || return 0
  systemctl disable --now sbx-sampler.timer || true
  systemctl stop sbx-sampler.service || true
  # The preserved RuntimeDirectory (its record of reported failures), while the unit is still loaded.
  systemctl clean --what=runtime sbx-sampler.service || true
  while read -r kind path; do
    [[ "$kind" == sampler && -n "$path" ]] || continue
    rm -f "$path"
    drop_manifest_lines -x -e "sampler $path"
    log "removed $path"
  done < <(grep '^sampler ' "$SBX_ENV_DIR/manifest" || true)
  systemctl daemon-reload || true
}

# check_worker_settings ENV_FILE: the deployment's worker settings in a bundle's worker.env or the host
# bundle's worker-defaults.env, each refused naming the setting and ENV_FILE. Sets W_ADDR, W_IDLE,
# W_IDLE_CEILING, W_CACHE_DROP, W_CACHE_DROP_CEILING, W_FPR_ORDER, W_LEASE_HINTS, W_LEASE_TIMING,
# W_SELF_FENCE, W_FSYNC and W_RELAY_LIVENESS.
# SH_WORKSPACE_IMAGE_MB is not one: the snapshot decides the workspace image (snapshot_workspace, from check_worker_target).
check_worker_settings() {
  local env="$1" addr idle ceiling cache_drop cache_drop_ceiling fpr_order hints timing self_fence fsync liveness key v
  addr="$(env_value RELAY_ADDR "$env")"
  [[ "$addr" =~ ^[A-Za-z0-9.-]+:[0-9]+$ ]] || die "RELAY_ADDR in $env must be host:port"
  [[ "$(env_value RELAY_TLS "$env")" == true ]] || die "RELAY_TLS in $env must be true"
  idle="$(env_value SH_WORKSPACE_IDLE "$env")"
  [[ -n "$idle" ]] ||
    die "$env has no SH_WORKSPACE_IDLE (a bundle from before increment 1b): re-run deploy/sbx/setup.sh and copy the new bundle"
  [[ "$idle" =~ ^[1-9][0-9]*h$ ]] || die "SH_WORKSPACE_IDLE in $env must be whole hours, e.g. 768h"
  ceiling="$(env_value SH_LEASE_IDLE_CEILING_S "$env")"
  ceiling="${ceiling:-$DEFAULT_IDLE_CEILING_S}"
  # At least 300 s: microvm-worker refuses to start with a ceiling below its default idle timeout.
  # At most 86400 s, setup.sh's cap: the janitor's wait must outlast it when a lease mode is allowed.
  [[ "$ceiling" =~ ^[1-9][0-9]{0,5}$ ]] && ((ceiling >= 300 && ceiling <= 86400)) ||
    die "SH_LEASE_IDLE_CEILING_S in $env must be a whole number of seconds, 300-86400"
  cache_drop="$(env_value SH_LEASE_CACHE_DROP_S "$env")"
  cache_drop="${cache_drop:-$DEFAULT_CACHE_DROP_S}"
  # microvm-worker's bounds (vmpool.MaxLeaseCacheDrop): 0 turns the drop off.
  [[ "$cache_drop" =~ ^(0|[1-9][0-9]{0,4})$ ]] && ((cache_drop <= 86400)) ||
    die "SH_LEASE_CACHE_DROP_S in $env must be a whole number of seconds, 0 (off) to 86400"
  cache_drop_ceiling="$(env_value SH_LEASE_CACHE_DROP_CEILING_S "$env")"
  cache_drop_ceiling="${cache_drop_ceiling:-$DEFAULT_CACHE_DROP_CEILING_S}"
  # microvm-worker's bounds: an owner's floor (vmpool.MinLeaseCacheDrop) to a day.
  [[ "$cache_drop_ceiling" =~ ^[1-9][0-9]{0,4}$ ]] && ((cache_drop_ceiling >= 30 && cache_drop_ceiling <= 86400)) ||
    die "SH_LEASE_CACHE_DROP_CEILING_S in $env must be a whole number of seconds, 30-86400"
  fpr_order="$(env_value SH_LEASE_FPR_ORDER "$env")"
  if [[ -z "$fpr_order" ]]; then
    # Absent (a bundle from before the setting) keeps the worker's default; a line with no value is
    # an operator's mistake, refused rather than defaulted.
    if grep -q '^SH_LEASE_FPR_ORDER=' "$env"; then
      die "SH_LEASE_FPR_ORDER in $env must be a page order from 0 to 10, or kernel"
    fi
    fpr_order="$DEFAULT_FPR_ORDER"
  fi
  # No leading zero: 0 is an order, not padding, and check_host_value compares the bundle as a string.
  [[ "$fpr_order" == kernel || "$fpr_order" =~ ^(0|[1-9]|10)$ ]] ||
    die "SH_LEASE_FPR_ORDER in $env must be a page order from 0 to 10, or kernel"
  hints="$(env_value SH_LEASE_HINTS "$env")"
  if [[ -z "$hints" ]]; then
    # As for the page order: absent keeps the worker's default, an empty line is refused.
    if grep -q '^SH_LEASE_HINTS=' "$env"; then
      die "SH_LEASE_HINTS in $env must be off, shadow or on"
    fi
    hints="$DEFAULT_LEASE_HINTS"
  fi
  [[ "$hints" =~ ^(off|shadow|on)$ ]] || die "SH_LEASE_HINTS in $env must be off, shadow or on"
  # Absent leaves it unset, the worker's default; an empty line is refused.
  timing="$(env_value SH_LEASE_TIMING "$env")"
  [[ -n "$timing" ]] || ! grep -q '^SH_LEASE_TIMING=' "$env" ||
    die "SH_LEASE_TIMING in $env must not be empty"
  [[ -z "$timing" ]] || valid_lease_timing "$timing" ||
    die "SH_LEASE_TIMING in $env must be $LEASE_TIMING_RULE"
  # The fence terms (host failover §6.3, §6.7), as microvm-worker reads them: a positive whole number
  # of seconds whose Duration does not overflow (its maxEnvSeconds), here without a sign or a leading
  # zero. Absent leaves each unset, the worker's default; an empty line is refused.
  self_fence="$(env_value SH_WORKER_SELF_FENCE_SECONDS "$env")"
  fsync="$(env_value SH_EXEC_FSYNC_SECONDS "$env")"
  for key in SH_WORKER_SELF_FENCE_SECONDS SH_EXEC_FSYNC_SECONDS; do
    v="$self_fence"
    [[ "$key" == SH_WORKER_SELF_FENCE_SECONDS ]] || v="$fsync"
    [[ -n "$v" ]] || ! grep -q "^$key=" "$env" || die "$key in $env must not be empty"
    [[ -z "$v" ]] || { [[ "$v" =~ ^[1-9][0-9]{0,9}$ ]] && ((v <= MAX_ENV_SECONDS)); } ||
      die "$key in $env must be a whole number of seconds, 1-$MAX_ENV_SECONDS"
  done
  # SH_RELAY_LIVENESS (host failover §6.4): 1 makes the worker require the relay's liveness frames, 0
  # uses them when offered, as microvm-worker reads it. Absent leaves it unset (0); an empty line is
  # refused.
  liveness="$(env_value SH_RELAY_LIVENESS "$env")"
  [[ -n "$liveness" ]] || ! grep -q '^SH_RELAY_LIVENESS=' "$env" || die "SH_RELAY_LIVENESS in $env must not be empty"
  [[ -z "$liveness" || "$liveness" =~ ^[01]$ ]] || die "SH_RELAY_LIVENESS in $env must be 0 or 1"
  W_ADDR="$addr" W_IDLE="$idle" W_IDLE_CEILING="$ceiling" W_CACHE_DROP="$cache_drop"
  W_CACHE_DROP_CEILING="$cache_drop_ceiling" W_FPR_ORDER="$fpr_order" W_LEASE_HINTS="$hints"
  W_LEASE_TIMING="$timing" W_SELF_FENCE="$self_fence" W_FSYNC="$fsync" W_RELAY_LIVENESS="$liveness"
}

# check_snapshot_arg: --snapshot is given and names a directory, not a path.
check_snapshot_arg() {
  [[ -n "$SNAPSHOT" ]] || die '--snapshot IMAGE is required'
  [[ "$SNAPSHOT" =~ ^[A-Za-z0-9._-]+$ ]] || die '--snapshot must be a directory name'
}

# check_worker_target WORKER_ID ENV_FILE: the checks of the worker binary, the snapshot, the budget and
# the host that both kinds of install end with (ENV_FILE: the bundle's worker.env or the host bundle's
# worker-defaults.env). Sets W_GUEST_MB (check_snapshot_ram), W_IMAGE_MB (snapshot_workspace), W_RECORD
# and W_TEMPLATE (check_template_record).
check_worker_target() {
  local id="$1" env="$2"
  # Plain path characters only: it is written into ExecStart with sed, where # or & would break it.
  [[ "$SBX_WORKER_BIN" =~ ^/[A-Za-z0-9._/-]+$ && -x "$SBX_WORKER_BIN" ]] ||
    die "no worker binary $SBX_WORKER_BIN: build it with CGO_ENABLED=0 go build -o $SBX_WORKER_BIN ./remote-worker/cmd/microvm-worker (SBX_WORKER_BIN must be an absolute path of plain characters: letters, digits, . _ - /)"
  # A worker from before SH_LEASE_HINTS=on refuses to start with it; one that has it reads
  # SH_LEASE_TIMING.
  [[ "$W_LEASE_HINTS" != on ]] || grep -q SH_LEASE_TIMING "$SBX_WORKER_BIN" ||
    die "SH_LEASE_HINTS=on in $env, but $SBX_WORKER_BIN is from before on and would refuse to" \
      "start: rebuild the binary first (CGO_ENABLED=0 go build -o $SBX_WORKER_BIN" \
      "./remote-worker/cmd/microvm-worker)"
  check_snapshot_arg
  [[ -d "$SBX_SRV/snapshots/$SNAPSHOT" ]] || die "no snapshot $SBX_SRV/snapshots/$SNAPSHOT (build it with deploy/microvm/build-snapshot.sh)"
  [[ "$BUDGET_MB" =~ ^[1-9][0-9]*$ ]] && ((BUDGET_MB > 1024)) || die '--budget-mb must be a whole number of MiB above 1024 (the unit reserve)'
  # It goes into a sed replacement and the unit's ExecStopPost= line (install_units).
  [[ "$SBX_LIBEXEC_DIR" =~ $PLAIN_PATH_RE ]] || die "SBX_LIBEXEC_DIR='$SBX_LIBEXEC_DIR' must be a plain absolute path"
  [[ -f "$SCRIPT_DIR/reap-vms.sh" ]] || die "no $SCRIPT_DIR/reap-vms.sh beside this script (the unit's ExecStopPost= helper): copy deploy/sbx whole"
  check_snapshot_ca
  check_snapshot_ram
  snapshot_workspace "$env"
  check_jail_path "$id"
  check_lease_state "$id"
  check_template_record "$id"
  check_shared
  check_shared_kept "$id"
  [[ -n "$FORCE" ]] || check_worker_idle "$id"
}

# dev_of PATH: the device number of the filesystem PATH is on (GNU stat on Linux, BSD stat elsewhere).
# The form is chosen by the kernel, not by falling back: GNU stat's -f %d is the free inode count.
# The install tests shim stat to put a directory on a device of its own.
dev_of() {
  if [[ "$(uname -s)" == Linux ]]; then stat -c %d "$1"; else stat -f %d "$1"; fi
}

# check_shared: SBX_SHARED, when set, is an existing directory named by a plain absolute path (it goes
# into the worker env as a line of its own), and is neither SBX_SRV nor inside it nor around it: the
# janitor frees SBX_SRV's workspaces, and only the owning worker may free a shared one. It is on another
# filesystem than SBX_SRV, too (host failover spec §3): a worker binary from before shared mode ignores
# SH_WORKSPACE_SHARED and would write the shared root with no attach gate, but it refuses to start
# unless its snapshots, workspaces and jail share one device, so this layout makes it fail closed.
# Sets W_ROOT_BASE, the directory the workspace roots go in.
check_shared() {
  local shared srv shared_dev srv_dev
  W_ROOT_BASE="$SBX_SRV/workspaces"
  [[ -n "$SBX_SHARED" ]] || return 0
  [[ "$SBX_SHARED" =~ $PLAIN_PATH_RE && -d "$SBX_SHARED" ]] ||
    die "SBX_SHARED='$SBX_SHARED' must be an existing directory (the shared workspace storage), named by an absolute path with no spaces and no trailing slash"
  shared="$(cd "$SBX_SHARED" && pwd -P)" || die "cannot resolve SBX_SHARED='$SBX_SHARED'"
  srv="$(cd "$SBX_SRV" && pwd -P)" || die "cannot resolve SBX_SRV='$SBX_SRV'"
  [[ "$shared" != "$srv" && "$shared" != "$srv"/* && "$srv" != "$shared"/* ]] ||
    die "SBX_SHARED='$SBX_SHARED' ($shared) must not be SBX_SRV ($srv), inside it or contain it: SBX_SRV is this host's own storage"
  shared_dev="$(dev_of "$shared")" && srv_dev="$(dev_of "$srv")" &&
    [[ "$shared_dev" =~ ^[0-9]+$ && "$srv_dev" =~ ^[0-9]+$ ]] ||
    die "cannot read the device of SBX_SHARED ($shared) or SBX_SRV ($srv)"
  [[ "$shared_dev" != "$srv_dev" ]] ||
    die "SBX_SHARED='$SBX_SHARED' ($shared) is on the same filesystem as SBX_SRV ($srv): host failover spec §3 puts them on different storage, so that an older worker binary, which knows nothing of shared mode, fails closed at its own same-device check instead of writing the shared root unguarded"
  # The host's recovery (see the header): a shared worker is never installed without it.
  local f missing=()
  for f in "$SBX_LIBEXEC_DIR/sbx-shared-root.sh" "$SBX_UNIT_DIR/sbx-shared-recover.path" "$SBX_UNIT_DIR/sbx-shared-recover.service"; do
    [[ -f "$f" ]] || missing+=("$f")
  done
  ((${#missing[@]} == 0)) ||
    die "SBX_SHARED is set, but this host has no shared-root recovery (missing: ${missing[*]}): a shared worker's start gate would never open and a fence's cut would have no recovery behind it. Install the host agent first (install-host.sh --host-agent HOST_BUNDLE_DIR installs sbx-shared-root.sh and its two units), then install this worker again"
  W_ROOT_BASE="$SBX_SHARED/workspaces"
}

# check_shared_kept WORKER_ID: a worker installed in shared mode is re-installed only with SBX_SHARED
# set, and set to the directory its workspace root is under. SBX_SHARED is an operator's setting,
# carried by no bundle, so a re-install without it (an agent's, or an operator's who left it out) would
# write the local root into the worker env, and one with another directory (a typo, or another mount
# point of the same storage) would write a root beside the data: either way the worker would serve
# empty workspaces while its data stays where it was. The path is compared as written, since it is
# what the worker env holds. Refused even with --force, which overrides a busy worker, not this.
# Shared unless the value is empty or 0, the janitor's fail-safe rule. Must run after check_shared,
# which sets W_ROOT_BASE.
check_shared_kept() {
  local env="$SBX_ENV_DIR/workers/$1.env" shared root
  [[ -f "$env" ]] || return 0
  shared="$(env_value SH_WORKSPACE_SHARED "$env")"
  [[ -n "$shared" && "$shared" != 0 ]] || return 0
  root="$(env_value SH_WORKSPACE_ROOT "$env")"
  [[ -n "$SBX_SHARED" ]] ||
    die "worker $1 is installed in shared mode ($env has SH_WORKSPACE_SHARED=$shared, SH_WORKSPACE_ROOT=$root), and SBX_SHARED is unset: this install would move its workspace root to local storage, away from its data. Re-run with SBX_SHARED set to the shared directory (the one $root is under); --force does not override this"
  [[ "$root" == "$W_ROOT_BASE/$1" ]] ||
    die "worker $1 is installed in shared mode with SH_WORKSPACE_ROOT=$root ($env), and SBX_SHARED='$SBX_SHARED' would move it to $W_ROOT_BASE/$1, away from its data. Re-run with SBX_SHARED set to the directory $root is under, written the same way; --force does not override this"
}

# validate_worker reads and checks the bundle and the flags, setting W_ID, W_TOK, W_CA_SRC (the relay
# CA to copy, if it exists) and, through check_worker_settings and check_worker_target, W_ADDR, W_IDLE,
# W_IMAGE_MB, W_IDLE_CEILING, W_CACHE_DROP, W_CACHE_DROP_CEILING, W_FPR_ORDER, W_LEASE_HINTS,
# W_LEASE_TIMING, W_SELF_FENCE, W_FSYNC, W_RELAY_LIVENESS, W_GUEST_MB, W_RECORD and W_TEMPLATE.
# It writes nothing and touches no unit, so a refusal comes before install_egress starts one.
validate_worker() {
  local env="$BUNDLE/worker.env" id tok
  [[ -f "$env" ]] || die "no $env: pass the bundle directory deploy/sbx/setup.sh wrote (workers/<id>)"
  id="$(env_value SANDBOX_ID "$env")"
  valid_id "$id" || die "SANDBOX_ID in $env is not a valid worker id"
  tok="$(env_value SANDBOX_TOKEN "$env")"
  [[ "$tok" =~ ^[0-9a-f]{64}$ ]] || die "SANDBOX_TOKEN in $env is not 64 hex characters: copy the bundle again"
  # A static relay token never gets an epoch-checked welcome, and a shared worker serves only after
  # one (host failover spec §10 item 4; plan 5 D12): this worker would never serve.
  [[ -z "$SBX_SHARED" ]] ||
    die "SBX_SHARED is set and $env carries a static SANDBOX_TOKEN: a worker in shared mode serves only after an epoch-checked attach, which a static token never gets, so worker $id would never serve. Install it without SBX_SHARED (its workspaces on this host's own storage), or as a store build the host agent installs with a worker token (install-host.sh --agent)"
  check_worker_settings "$env"
  check_worker_target "$id" "$env"
  W_ID="$id" W_TOK="$tok" W_TOKEN_FILE='' W_DEFAULTS_SHA='' W_CA_SRC="$BUNDLE/relay-ca.crt"
}

# The keys of the host bundle's worker-defaults.env (see the header): validate_worker's keys of a
# worker.env, minus SANDBOX_ID and SANDBOX_TOKEN.
AGENT_DEFAULT_KEYS='RELAY_ADDR RELAY_TLS SH_WORKSPACE_IDLE SH_WORKSPACE_IMAGE_MB SH_LEASE_IDLE_CEILING_S SH_LEASE_CACHE_DROP_S SH_LEASE_CACHE_DROP_CEILING_S SH_LEASE_FPR_ORDER SH_LEASE_HINTS SH_LEASE_TIMING SH_WORKER_SELF_FENCE_SECONDS SH_EXEC_FSYNC_SECONDS SH_RELAY_LIVENESS'
# A template worker's id, the relay's shape for a worker that attaches with a worker token:
# sbx_<template id with - as _>_<12 hex>.
TEMPLATE_WORKER_RE='^sbx_[a-z0-9_]+_[0-9a-f]{12}$'
JWS_RE='^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
MAX_TOKEN_BYTES=8192

# validate_agent_worker: validate_worker's part for an --agent install (see the header), from the host
# bundle AGENT_DIR, the template record and the token file. Sets the same W_* (W_TOK empty), plus
# W_TOKEN_FILE and W_DEFAULTS_SHA. Each refusal comes before anything is written, and none prints a
# value of the defaults or the token.
validate_agent_worker() {
  local dir="${AGENT_DIR%/}" env line key rec id tf mode size tok
  env="$dir/worker-defaults.env"
  [[ -f "$env" ]] || die "no $env: pass the host bundle directory (worker-defaults.env [+ relay-ca.crt], from deploy/sbx/setup.sh)"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -n "$line" ]] || continue
    key="${line%%=*}"
    [[ "$line" == *=* && "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] ||
      die "$env has a line that is not KEY=VALUE: it holds only the worker defaults ($AGENT_DEFAULT_KEYS)"
    [[ " $AGENT_DEFAULT_KEYS " == *" $key "* ]] ||
      die "$env has $key, which is not a worker default: it holds only $AGENT_DEFAULT_KEYS (the worker id comes from the template record, its token from --token-file)"
  done <"$env"
  check_worker_settings "$env"
  if [[ -e "$dir/relay-ca.crt" ]]; then
    grep -q -- '-----BEGIN CERTIFICATE-----' "$dir/relay-ca.crt" 2>/dev/null || die "$dir/relay-ca.crt holds no PEM certificate"
  fi
  check_snapshot_arg
  rec="$SBX_SRV/templates/$SNAPSHOT.json"
  [[ -f "$rec" ]] || die "no template record $rec: an --agent install needs the build's record (template-build.sh writes it beside the snapshot)"
  command -v jq >/dev/null || die "needs jq on PATH to read the template record $rec"
  id="$(jq -r '.worker // empty' "$rec" 2>/dev/null || true)"
  [[ "$id" =~ $TEMPLATE_WORKER_RE ]] && valid_id "$id" ||
    die "the template record $rec names worker ${id:-<none>}, which is not a template worker (sbx_<template>_<12 hex>): it could not attach with a worker token"
  # An operator's worker (an env file and no agent-installing line) is never the agent's to take over,
  # re-token or roll back.
  if [[ -e "$SBX_ENV_DIR/workers/$id.env" || -L "$SBX_ENV_DIR/workers/$id.env" ]] &&
    ! grep -qxF "agent-installing $id" "$SBX_ENV_DIR/manifest" 2>/dev/null; then
    die "worker $id was installed by an operator ($SBX_ENV_DIR/workers/$id.env exists and $SBX_ENV_DIR/manifest has no agent-installing line for it): an --agent install never takes over an operator's worker"
  fi
  # The one path the agent writes, so the rollback and --uninstall delete it by the worker id.
  tf="$SBX_ENV_DIR/workers/$id.token"
  [[ "$TOKEN_FILE" == "$tf" ]] || die "--token-file must be $tf, the agent's token file for worker $id"
  [[ -f "$tf" && ! -L "$tf" ]] || die "$tf must be a regular file, not a symlink"
  # Owned by the user running this (root on a host; the agent writes it as root, spec §4.1). By uid
  # from stat rather than [[ -O ]], so the test can show a file it cannot chown.
  [[ "$(stat -c %u "$tf" 2>/dev/null || stat -f %u "$tf")" == "$(id -u)" ]] ||
    die "$tf must be owned by $(id -un) (uid $(id -u)), the user running this script"
  mode="$(stat -c %a "$tf" 2>/dev/null || stat -f %Lp "$tf")"
  [[ "$mode" == 600 ]] || die "$tf must have mode 600 (it has $mode)"
  size="$(wc -c <"$tf" | tr -d ' ')"
  ((size <= MAX_TOKEN_BYTES)) || die "$tf holds $size bytes: a worker token is a three-part JWS of at most $MAX_TOKEN_BYTES bytes"
  # $(<) drops every trailing newline (and a NUL byte, with a warning): the byte count says whether
  # the file held exactly the token and at most one newline.
  { tok="$(<"$tf")"; } 2>/dev/null
  [[ "$tok" =~ $JWS_RE ]] && ((size == ${#tok} || size == ${#tok} + 1)) ||
    die "$tf does not hold a three-part JWS (three base64url parts joined by dots, then at most one newline)"
  check_worker_target "$id" "$env"
  W_ID="$id" W_TOK='' W_TOKEN_FILE="$tf" W_DEFAULTS_SHA="$(sha256_of "$env")" W_CA_SRC="$dir/relay-ca.crt"
}

# check_lease_state WORKER_ID: the worker's .lease-state, if there is one, is a real directory (as the
# janitor requires before it removes a state file there), so clear_boot_marker never reaches through a
# symlink. A refusal comes before anything is written.
check_lease_state() {
  local dir="$SBX_SRV/workspaces/$1/.lease-state"
  [[ -e "$dir" || -L "$dir" ]] || return 0
  [[ -d "$dir" && ! -L "$dir" ]] ||
    die "$dir is a symlink or not a directory: move it aside (the worker keeps its lease state files there), then re-run"
  [[ ! -d "$dir/.boot" || -L "$dir/.boot" ]] || die "$dir/.boot is a directory: remove it, then re-run"
}

# check_worker_idle WORKER_ID: refuses to restart an active worker that runs VMs or holds open leases
# (see the header). VMs: the pool-N cgroups in its slice that hold a process (reap-vms.sh's test:
# `populated 1` in cgroup.events, or a pid in cgroup.procs). Leases: the key state files
# (<key>.json) whose `open` record is set, the ones the next start ends as worker_restart (or
# host_moved, on another host that adopts them). The host
# is read first, so an idle host asks systemd nothing; an inactive or failed unit has nothing a
# start would not end too, but one between states (activating, deactivating, reloading) counts as active.
# The leases are read in the workspace root (W_ROOT_BASE, check_shared): with SBX_SHARED, on the shared
# root, read only, so from any host. There an open lease may be another host's (the owner of the root,
# serving it), so the count fails closed and the refusal says so. A hung shared mount (CephFS) blocks
# this read, and the install with it.
check_worker_idle() {
  local slice="${SBX_CGROUP_ROOT:-/sys/fs/cgroup}/sbx.slice/sbx-$1.slice" state="$W_ROOT_BASE/$1/.lease-state" d f vms=0 leases=0 shared=''
  for d in "$slice"/pool-*/; do
    d="${d%/}"
    [[ -d "$d" && "${d##*/}" =~ ^pool-[0-9]+$ ]] || continue
    if [[ -f "$d/cgroup.events" ]]; then
      grep -qx 'populated 1' "$d/cgroup.events" && vms=$((vms + 1))
    elif grep -q '[0-9]' "$d/cgroup.procs" 2>/dev/null; then
      vms=$((vms + 1))
    fi
  done
  for f in "$state"/*.json; do
    [[ -f "$f" ]] && grep -qE '"open":[[:space:]]*\{' "$f" && leases=$((leases + 1))
  done
  ((vms + leases > 0)) || return 0
  # active, or between states (a worker mid-start is restoring VMs; mid-stop or mid-reload still runs them)
  if ! systemctl is-active --quiet "sbx-worker@$1.service"; then
    case "$(systemctl show -p ActiveState --value "sbx-worker@$1.service" 2>/dev/null)" in
    activating | deactivating | reloading | refreshing) ;;
    *) return 0 ;;
    esac
  fi
  [[ -z "$SBX_SHARED" ]] ||
    shared="; $state is on the shared root (SBX_SHARED), so its open leases may be served by another host: --force restarts this worker regardless"
  die "sbx-worker@$1 is busy: $vms VM cgroup(s) in use in $slice and $leases open lease(s) in $state; a re-install restarts it, which ends them (its leases as worker_restart, or host_moved where another host adopts them). Re-run when it is idle, or pass --force to restart it anyway$shared"
}

# clear_boot_marker WORKER_ID: deletes the worker's lease boot marker, .lease-state/.boot, before the
# worker (re)starts. A worker built before the marker never writes lease=off, so after a rollback past
# it a marker could still say lease=on, and the next lease-on boot would trust root_wrote = false on
# states a lease-off boot made untrue (ruling R7). With no marker, that boot marks root_wrote on every
# known state, conservatively. A symlinked marker goes as the link (rm never follows it); the
# directory itself was checked by check_lease_state.
clear_boot_marker() {
  # Not on a shared root: this host may not own it, and nothing may write there before the worker
  # attaches (attach-before-write, host failover spec §6.3). The worker's Adopt, after attach, writes
  # the marker itself.
  [[ -z "$SBX_SHARED" ]] || return 0
  local f="$W_ROOT_BASE/$1/.lease-state/.boot"
  [[ -e "$f" || -L "$f" ]] || return 0
  rm -f -- "$f"
}

# check_template_record WORKER_ID: when template-build.sh wrote a record for the snapshot
# ($SBX_SRV/templates/<snapshot>.json), the worker is wired to it (SH_TEMPLATE_RECORD and
# SANDBOX_TEMPLATE, its template id), so it checks the record against its snapshot at every start.
# The record must name this worker: a bundle of another worker is refused here, before anything is
# written, rather than left to crash-loop. No record (a snapshot built without template-build.sh):
# no check, as before. Sets W_RECORD and W_TEMPLATE (empty without a record).
# A record whose spec has egress false (a template with no network, e.g. a benchmark's, X11) needs
# --no-egress: without it the worker would get this host's egress allowlist (M15). A record with
# egress true installed with --no-egress is allowed (its sandboxes have no network) and logged.
check_template_record() {
  local rec="$SBX_SRV/templates/$SNAPSHOT.json" tid worker egress
  W_RECORD='' W_TEMPLATE=''
  [[ -e "$rec" ]] || return 0
  command -v jq >/dev/null || die "needs jq on PATH to read the template record $rec"
  [[ "$(jq -r '.schema // empty' "$rec" 2>/dev/null)" == moca-sbx-template/1 ]] ||
    die "$rec is not a template record (schema moca-sbx-template/1, from template-build.sh)"
  tid="$(jq -r '.id // empty' "$rec")" worker="$(jq -r '.worker // empty' "$rec")"
  [[ "$tid" =~ ^[A-Za-z0-9._-]+$ ]] || die "$rec has no valid template id"
  [[ "$worker" == "$1" ]] ||
    die "the template record $rec is for worker ${worker:-<none>}, not this bundle's $1: pass the bundle of $worker, or the snapshot of $1"
  # `has` rather than `//`: jq's `//` treats false as absent.
  egress="$(jq -r 'if has("egress") then (.egress | tostring) else "" end' "$rec")"
  [[ "$egress" != false || -n "$NO_EGRESS" ]] ||
    die "the template record $rec has egress false (no network): install it with --no-egress, or the worker gets this host's egress allowlist"
  [[ "$egress" != true || -z "$NO_EGRESS" ]] ||
    log "template $tid has egress true, but --no-egress installs it without guest egress: its sandboxes have no network"
  W_RECORD="$rec" W_TEMPLATE="$tid"
}

install_worker() {
  local id="$W_ID" addr="$W_ADDR" tok="$W_TOK" idle="$W_IDLE" image_mb="$W_IMAGE_MB" guest_mb="$W_GUEST_MB" ceiling="$W_IDLE_CEILING" cache_drop="$W_CACHE_DROP" ca=''
  local cache_drop_ceiling="$W_CACHE_DROP_CEILING" fpr_order="$W_FPR_ORDER" hints="$W_LEASE_HINTS" ca_src="$W_CA_SRC"
  install -d -m 0700 "$SBX_ENV_DIR" "$SBX_ENV_DIR/workers"
  if [[ -n "$AGENT_DIR" ]]; then
    # The old agent-installed line goes first, so a re-install that dies part way (or a host that
    # loses power) reads as not installed.
    [[ ! -f "$SBX_ENV_DIR/manifest" ]] || drop_manifest_lines -e "agent-installed $id "
    record "agent-installing $id"
    # From here a failed exit rolls back what this install wrote (agent_rollback). The id goes in a
    # global: the trap runs after install_worker's locals are gone.
    AGENT_ENABLED='' AGENT_ROLLBACK_ID="$id"
    trap 'agent_rollback "$AGENT_ROLLBACK_ID" $?' EXIT
  fi
  if [[ -f "$ca_src" ]]; then
    grep -q -- '-----BEGIN CERTIFICATE-----' "$ca_src" || die "$ca_src holds no PEM certificate"
    install -m 0644 "$ca_src" "$SBX_ENV_DIR/workers/$id-relay-ca.crt"
    ca="$SBX_ENV_DIR/workers/$id-relay-ca.crt"
    record "file $ca"
  fi
  install -d -m 0700 "$SBX_SRV/workspaces/$id" "$(jail_dir "$id")"
  # An existing shared root keeps its mode: other hosts' installs made it.
  [[ -z "$SBX_SHARED" || -d "$W_ROOT_BASE/$id" ]] || install -d -m 0700 "$W_ROOT_BASE/$id"
  clear_boot_marker "$id"
  (
    umask 077
    {
      printf 'RELAY_ADDR=%s\nRELAY_TLS=true\nSANDBOX_ID=%s\n' "$addr" "$id"
      if [[ -n "$W_TOKEN_FILE" ]]; then
        printf 'SANDBOX_TOKEN_FILE=%s\n' "$W_TOKEN_FILE"
      else
        printf 'SANDBOX_TOKEN=%s\n' "$tok"
      fi
      [[ -z "$ca" ]] || printf 'RELAY_CA_FILE=%s\n' "$ca"
      printf 'SH_SNAPSHOT_DIR=%s\nSH_SNAPSHOT_IMAGE=%s\nSH_GUEST_RAM_MB=%s\n' "$SBX_SRV/snapshots" "$SNAPSHOT" "$guest_mb"
      [[ -z "$W_RECORD" ]] || printf 'SH_TEMPLATE_RECORD=%s\nSANDBOX_TEMPLATE=%s\n' "$W_RECORD" "$W_TEMPLATE"
      printf 'SH_WORKSPACE_ROOT=%s\nSH_CHROOT_BASE=%s\n' "$W_ROOT_BASE/$id" "$(jail_dir "$id")"
      [[ -z "$SBX_SHARED" ]] || printf 'SH_WORKSPACE_SHARED=1\n'
      printf 'SH_PARENT_CGROUP=sbx.slice/sbx-%s.slice\n' "$id"
      # The worker's control socket, in the unit's RuntimeDirectory= (sbx-worker@.service).
      printf 'SH_CONTROL_SOCKET=/run/sbx/workers/%s/control.sock\n' "$id"
      # The verify cache under SBX0's own tree, where template-build.sh's seed writes it.
      printf 'SH_VERIFY_CACHE_DIR=%s\n' "$SBX_SRV/verify-cache"
      printf 'SH_MAX_COMMITTED_MB=%s\nSH_WORKSPACE_IDLE=%s\nSH_WORKSPACE_IMAGE_MB=%s\n' "$BUDGET_MB" "$idle" "$image_mb"
      printf 'SH_LEASE_IDLE_CEILING_S=%s\nSH_LEASE_CACHE_DROP_S=%s\nSH_LEASE_CACHE_DROP_CEILING_S=%s\nSH_LEASE_FPR_ORDER=%s\nSH_LEASE_HINTS=%s\n' \
        "$ceiling" "$cache_drop" "$cache_drop_ceiling" "$fpr_order" "$hints"
      [[ -z "$W_LEASE_TIMING" ]] || printf 'SH_LEASE_TIMING=%s\n' "$W_LEASE_TIMING"
      # The fence terms the host agent reports (host-agent.sh's fence_report), only when set.
      [[ -z "$W_SELF_FENCE" ]] || printf 'SH_WORKER_SELF_FENCE_SECONDS=%s\n' "$W_SELF_FENCE"
      [[ -z "$W_FSYNC" ]] || printf 'SH_EXEC_FSYNC_SECONDS=%s\n' "$W_FSYNC"
      [[ -z "$W_RELAY_LIVENESS" ]] || printf 'SH_RELAY_LIVENESS=%s\n' "$W_RELAY_LIVENESS"
      [[ -n "$NO_EGRESS" ]] || printf 'MOCA_EGRESS_CONTROL_SOCK=/run/moca-egress/control.sock\n'
    } >"$SBX_ENV_DIR/workers/$id.env"
  )
  chmod 0600 "$SBX_ENV_DIR/workers/$id.env"
  printf '[Unit]\nDescription=SBX0 sandbox worker %s (slice)\n\n[Slice]\nMemorySwapMax=0\n' "$id" \
    >"$SBX_UNIT_DIR/sbx-$id.slice"
  # The worker's dependency on moca-egress, only with egress: Wants= + After=, not Requires=, so a
  # moca-egress restart does not stop the worker (why: deploy/microvm/moca-egress.service). A
  # re-install with --no-egress removes it.
  local dropin_dir="$SBX_UNIT_DIR/sbx-worker@$id.service.d"
  if [[ -n "$NO_EGRESS" ]]; then
    rm -f "$dropin_dir/egress.conf"
    rmdir "$dropin_dir" 2>/dev/null || true
  else
    install -d -m 0755 "$dropin_dir"
    printf '[Unit]\nAfter=moca-egress.service\nWants=moca-egress.service\n' >"$dropin_dir/egress.conf"
    chmod 0644 "$dropin_dir/egress.conf"
  fi
  # The shared root's start gate (see the header), before the daemon-reload and the restart.
  # check_shared refused a shared worker on a host without the recovery that opens it.
  local gate_conf="$dropin_dir/shared.conf" gated=''
  if [[ -n "$SBX_SHARED" ]]; then
    write_gate_dropin "$id"
    gated=1
  else
    rm -f "$gate_conf"
    [[ ! -f "$SBX_ENV_DIR/manifest" ]] || drop_manifest_lines -x -e "file $gate_conf"
    rmdir "$dropin_dir" 2>/dev/null || true
  fi
  record "worker sbx-worker@$id $SBX_ENV_DIR/workers/$id.env $SBX_UNIT_DIR/sbx-$id.slice"
  systemctl daemon-reload || die "systemctl daemon-reload failed before starting sbx-worker@$id"
  # enable (or disable, with SBX_WORKER_AT_BOOT=0), then exactly one restart: a first install starts
  # the unit, a re-install picks up the new env file once (enable --now followed by restart would start
  # a fresh unit twice). disable is what makes a re-install with 0 undo an earlier install's enable.
  # An --agent install is never enabled for boot: under the host agent the wanted state decides what
  # runs (#796).
  if [[ -n "$AGENT_DIR" ]]; then
    systemctl disable "sbx-worker@$id.service"
    log "sbx-worker@$id is not enabled for boot (--agent): the host agent starts it"
  elif [[ "$SBX_WORKER_AT_BOOT" == 1 ]]; then
    systemctl enable "sbx-worker@$id.service"
    # The rollback disables the unit only if this ran (an --agent install never gets here today).
    AGENT_ENABLED=1
  else
    systemctl disable "sbx-worker@$id.service"
  fi
  # A worker that crash-looped into `failed` (StartLimitBurst, e.g. a missing snapshot) refuses a
  # restart with "start request repeated too quickly" until reset; a re-run after the fix is how an
  # operator brings it back (as deploy/microvm/setup-microvm.sh does).
  systemctl reset-failed "sbx-worker@$id.service" || true
  [[ -z "$SBX_SHARED" ]] || warn_mixed_builds "$id"
  systemctl restart "sbx-worker@$id.service" || die "sbx-worker@$id failed to start; the reason is in: journalctl -u sbx-worker@$id"
  # An operator's install over an id the agent installed makes it the operator's, once its restart
  # succeeded: the agent lines and the agent's token file go, so the agent never takes it over,
  # re-tokens or rolls it back. An operator install that fails before here takes nothing over, so the
  # agent can still repair the worker.
  [[ -n "$AGENT_DIR" ]] || operator_takeover "$id"
  remove_legacy_jail "$id"
  if [[ -n "$NO_WAIT" ]]; then
    log "sbx-worker@$id started; not waiting for it to attach (--no-wait)"
  elif [[ -n "$gated" && ! -e "${SBX_SHARED_STATE:-/run/sbx/shared}/ok" ]]; then
    log "sbx-worker@$id: the shared root's gate is closed (no ${SBX_SHARED_STATE:-/run/sbx/shared}/ok), so systemd skipped its start; not waiting for it to attach: the host agent's first wanted run after the gate opens starts it ($SBX_LIBEXEC_DIR/sbx-shared-root.sh status says why the gate is closed)"
  else
    wait_attached "$id"
  fi
  # Only now is an --agent install done: the rollback stays armed through the attach wait.
  if [[ -n "$AGENT_DIR" ]]; then
    record "agent-installed $id $W_DEFAULTS_SHA"
    trap - EXIT
  fi
}

# warn_mixed_builds ID: says so when another shared worker on this host runs a build other than
# SBX_WORKER_BIN (see the header). It restarts nothing.
warn_mixed_builds() {
  local id="$1" wenv wid wsh pid old=()
  for wenv in "$SBX_ENV_DIR"/workers/*.env; do
    [[ -f "$wenv" ]] || continue
    wid="${wenv##*/}"; wid="${wid%.env}"
    [[ "$wid" != "$id" ]] || continue
    grep -q "^worker sbx-worker@$wid " "$SBX_ENV_DIR/manifest" 2>/dev/null || continue
    wsh="$(env_value SH_WORKSPACE_SHARED "$wenv")"
    [[ -n "$wsh" && "$wsh" != 0 ]] || continue
    pid="$(systemctl show -p MainPID --value "sbx-worker@$wid.service" 2>/dev/null || true)"
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || continue
    [[ "${SBX_PROC_DIR:-/proc}/$pid/exe" -ef "$SBX_WORKER_BIN" ]] || old+=("sbx-worker@$wid")
  done
  ((${#old[@]} == 0)) ||
    log "WARNING: ${old[*]} on this host still run(s) another build than $SBX_WORKER_BIN, which sbx-worker@$id now starts: two builds on one host's shared root are unsafe once its gate is armed (an older worker does not read the gate after its fsyncs, so a newer one's fence cut could have it report done an Exec whose data was dropped). Stop every shared worker on this host, then start them all (the runbook's upgrade order); this install restarts nothing else"
}

operator_takeover() { # operator_takeover ID: an operator's install of ID drops the agent's lines and token
  local id="$1"
  if [[ -f "$SBX_ENV_DIR/manifest" ]] &&
    { grep -qxF "agent-installing $id" "$SBX_ENV_DIR/manifest" || grep -qF "agent-installed $id " "$SBX_ENV_DIR/manifest"; }; then
    drop_manifest_lines -e "agent-installed $id "
    drop_manifest_lines -x -e "agent-installing $id"
    log "sbx-worker@$id was installed by the host agent; it is now an operator's install (its agent lines and token file removed)"
  fi
  rm -f "$SBX_ENV_DIR/workers/$id.token" "$SBX_ENV_DIR/workers/$id.token.times"
}

invocation() { # invocation WORKER_ID -> the unit's current InvocationID, or nothing
  systemctl show -p InvocationID --value "sbx-worker@$1.service" 2>/dev/null | sed 's/^InvocationID=//' || true
}

# attach_state <journal text> -> "<count of attached/ended lines> <last: attached|ended|none>"
attach_state() {
  local line n=0 last=none
  while IFS= read -r line; do
    case "$line" in
    *"attached, serving execs"*) n=$((n + 1)) last=attached ;;
    *"stream ended"*) n=$((n + 1)) last=ended ;;
    esac
  done <<<"$1"
  printf '%s %s' "$n" "$last"
}

# The rule of deploy/microvm/setup-microvm.sh --remote (attach_state, verify_attached_remote). The
# worker logs `attached, serving execs` as soon as its stream opens, before the relay reads the
# token; a refused token ends the stream milliseconds later (`stream ended (...); reconnecting`) and
# the worker retries after a backoff. Refusals are normal for a while after a template is added: the
# relay sees the new token file only once the kubelet syncs the Secret, about a minute. So an earlier
# refusal does not fail the wait; an attach counts once it HOLDS: in the current invocation the last
# attached/ended line is an attached one, and the count and the last line are unchanged across
# SBX_ATTACH_SETTLE seconds (at least 1, to outlast the worker's first backoff of at most 750ms).
# The journal is captured once per look, never piped into `grep -q`: under pipefail grep's early
# exit can SIGPIPE journalctl, and a negated check would then read as success. Bounded by the wall
# clock: polls start until SBX_ATTACH_TIMEOUT has passed, and the first one always runs.
wait_attached() {
  local id="$1" inv='' now out first agent='' deadline=$((SECONDS + SBX_ATTACH_TIMEOUT))
  while :; do
    inv="$(invocation "$id")"
    if [[ -n "$inv" ]]; then
      out="$(journalctl -q --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$inv" 2>/dev/null || true)"
      first="$(attach_state "$out")"
      if [[ "$first" == *" attached" ]]; then
        sleep "$SBX_ATTACH_SETTLE"
        now="$(invocation "$id")"
        out="$(journalctl -q --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$inv" 2>/dev/null || true)"
        if [[ "$now" == "$inv" && "$(attach_state "$out")" == "$first" ]]; then
          log "sbx-worker@$id attached to the relay"
          return 0
        fi
      fi
    fi
    ((SECONDS < deadline)) || break
    sleep 1
  done
  # On a host with a host agent, its wanted-state run (every 15 s) stops a registered build's worker
  # that no lease wants: an operator's install is then complete, and only the wait failed. Only for a
  # cleanly stopped unit (ActiveState inactive): a failed one crashed, an activating one is between
  # Restart=on-failure attempts, and is-active's non-zero exit covers both.
  if [[ -z "$AGENT_DIR" && -f "$SBX_UNIT_DIR/sbx-host-agent-wanted.timer" &&
    "$(systemctl show -p ActiveState --value "sbx-worker@$id.service" 2>/dev/null)" == inactive ]]; then
    agent=" Or, for a registered build's worker, this host's agent stopped it, as no lease wants it: the install is complete; check it with mocactl sbx templates activate ID --wait, and pass --no-wait next time."
  fi
  die "sbx-worker@$id did not stay attached within ${SBX_ATTACH_TIMEOUT}s (a wrong or revoked token, TLS or DNS; a newly added worker's token can take about a minute to reach the relay, so re-run or raise SBX_ATTACH_TIMEOUT).$agent The reason is in: journalctl -u sbx-worker@$id _SYSTEMD_INVOCATION_ID=$inv"
}

drop_manifest_lines() { # drop_manifest_lines -e FIXED... : remove every manifest line containing one
  { grep -v -F "$@" "$SBX_ENV_DIR/manifest" || true; } >"$SBX_ENV_DIR/manifest.new"
  mv "$SBX_ENV_DIR/manifest.new" "$SBX_ENV_DIR/manifest"
}

# stop_build_scopes: stop every active template build scope, sbx-build-<pid>.scope in sbx.slice
# (deploy/microvm/build-snapshot.sh, #1124), before the shared units go. A build the host agent
# started is bound to the agent's service and stops with it, but one started by hand is bound to
# nothing, and a build left running would hold sbx.slice. Through systemd, never an rmdir of the
# scope's cgroup: the scope is systemd's unit (only its subtree is the build's), and stopping it ends
# the build with SIGTERM, which its signal trap turns into its teardown (its VMM reaped, its jail
# unmounted, its VMs' cgroups removed). Best effort.
stop_build_scopes() {
  local unit
  while read -r unit _; do
    [[ "$unit" =~ ^sbx-build-[0-9]+\.scope$ ]] || continue
    if systemctl stop "$unit"; then
      log "stopped $unit, a template build still running (no SBX0 worker left on this host)"
    else
      echo "WARNING: could not stop $unit, a template build still running; stop it with: systemctl stop $unit" >&2
    fi
  done < <(systemctl list-units --type=scope --state=active --plain --no-legend 'sbx-build-*.scope' 2>/dev/null || true)
}

# Once the manifest names no worker, the units it lists as shared (`unit <path>`: the template unit
# and sbx.slice) have nothing left to serve: remove them and their lines, after stopping any template
# build still running in sbx.slice (stop_build_scopes). Only what the manifest lists, so a host whose
# manifest is gone keeps whatever is there.
remove_shared_units() {
  local kind path
  [[ -f "$SBX_ENV_DIR/manifest" ]] || return 0
  ! grep -q '^worker ' "$SBX_ENV_DIR/manifest" || return 0
  stop_build_scopes
  while read -r kind path; do
    [[ "$kind" == unit && -n "$path" ]] || continue
    # Removing a slice's file leaves the slice loaded in systemd (empty) until a reboot: stop it
    # first. Its worker slices were stopped by their own uninstalls, so nothing runs in it.
    [[ "$path" != *.slice ]] || systemctl stop "$(basename "$path")" || true
    rm -f "$path"
    # A drop-in's directory goes with its last file.
    [[ "$(dirname "$path")" != *.d ]] || rmdir "$(dirname "$path")" 2>/dev/null || true
    drop_manifest_lines -x -e "unit $path"
    log "removed $path (no SBX0 worker left on this host)"
  done < <(grep '^unit ' "$SBX_ENV_DIR/manifest" || true)
  remove_read_ahead
  remove_sampler
  remove_egress
}

# The moca-egress this script installed goes with the last worker: stopped, then its unit removed, but
# only while the unit still has the content this script wrote (another install, such as the P6
# setup-microvm.sh, may have replaced it and its worker depends on it). The env file is the operator's
# allowlist: it goes only if it still hashes to what was seeded (a manifest without a digest falls back
# to comparing with the seed -- or with the legacy GitHub-only seed, which an older script's fresh
# install wrote and which is not an operator's edit). A moca-egress.service the manifest does not list
# was never ours. An `egress <kind>` this script does not know (a later version's) is left alone, line
# and file.
remove_egress() {
  local kind path sha
  [[ -f "$SBX_ENV_DIR/manifest" ]] || return 0
  while read -r kind path sha; do
    [[ -n "$path" ]] || continue
    case "$kind" in
    unit)
      if egress_unit_is_ours "$path" "$sha"; then
        systemctl disable --now moca-egress.service || true
        rm -f "$path"
        log "removed $path (no SBX0 worker left on this host)"
      elif [[ -e "$path" ]]; then
        log "kept $path (changed by another install)"
      fi
      ;;
    file)
      if [[ ! -f "$path" ]]; then
        :
      elif [[ -n "$sha" && "$(sha256_of "$path")" != "$sha" ]] ||
        [[ -z "$sha" && "$(cat "$path")" != "$(egress_seed)" &&
          "$(cat "$path")" != "MOCA_EGRESS_ALLOW=$LEGACY_EGRESS_ALLOW" ]]; then
        log "kept $path (edited)"
      else
        rm -f "$path"
        log "removed $path"
      fi
      ;;
    credential)
      remove_credential_file "$path" || continue
      [[ "$path" != *sbx-credentials.conf ]] ||
        log 'credential injection removed with the last worker; re-run install-host.sh --egress after installing a worker'
      ;;
    *) continue ;;
    esac
    egress_forget "$kind" "$path"
  done < <(sed -n 's/^egress //p' "$SBX_ENV_DIR/manifest")
}

# The janitor's paths go into sed replacements and a unit file: plain absolute paths only.
PLAIN_PATH_RE='^/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$'
JANITOR_URL_RE='^https://[A-Za-z0-9.-]+(:[0-9]+)?$' # janitor.sh's own rule

install_janitor() {
  local b="$JANITOR" url age v line ca=''
  local t
  for t in jq curl; do command -v "$t" >/dev/null || die "needs $t on PATH: the janitor (deploy/sbx/janitor.sh) calls it"; done
  for v in SBX_ENV_DIR SBX_SRV SBX_LIBEXEC_DIR SBX_UNIT_DIR; do
    [[ "${!v}" =~ $PLAIN_PATH_RE ]] || die "$v='${!v}' must be a plain absolute path"
  done
  [[ -f "$b/janitor.env" && -f "$b/janitor.token" ]] ||
    die "no $b/janitor.env and janitor.token: pass the bundle directory deploy/sbx/setup.sh wrote (janitor/)"
  # Only the two settings: the token belongs in janitor.token alone (spec §8.1), never an env line.
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == SBX_API_URL=* || "$line" == SBX_JANITOR_AGE=* ]] ||
      die "$b/janitor.env has a line other than SBX_API_URL= or SBX_JANITOR_AGE= (${line%%=*}): re-run deploy/sbx/setup.sh and copy the new bundle"
  done <"$b/janitor.env"
  url="$(env_value SBX_API_URL "$b/janitor.env")"
  [[ "$url" =~ $JANITOR_URL_RE ]] || die "SBX_API_URL in $b/janitor.env must be https://<api host>"
  age="$(env_value SBX_JANITOR_AGE "$b/janitor.env")"
  # Decimal without a leading zero (the janitor's own rule: bash reads 03600 as octal), and above a
  # floor of 60 s. setup.sh's own minimum is 60 minutes; the real check against the token lifetime
  # stays there (spec §8.1), where the lifetime is known.
  [[ "$age" =~ ^(0|[1-9][0-9]{0,8})$ ]] || die "SBX_JANITOR_AGE in $b/janitor.env must be whole seconds, in decimal without a leading zero"
  ((10#$age > 60)) || die "SBX_JANITOR_AGE in $b/janitor.env is ${age} s: it must exceed 60 s (re-run deploy/sbx/setup.sh and copy the new bundle)"
  # [[:graph:]], not [!-~]: under a UTF-8 locale the latter can NOMATCH printable ASCII it should
  # match (the LC_ALL=C workaround's bug class; same fix as setup.sh's janitor-token check).
  [[ "$(<"$b/janitor.token")" =~ ^[[:graph:]]{32,}$ ]] || die "$b/janitor.token does not hold a token of 32+ printable characters: copy the bundle again"
  if [[ -f "$b/api-ca.crt" ]]; then
    grep -q -- '-----BEGIN CERTIFICATE-----' "$b/api-ca.crt" || die "$b/api-ca.crt holds no PEM certificate"
    ca="$SBX_ENV_DIR/janitor-api-ca.crt"
  fi

  install -d -m 0700 "$SBX_ENV_DIR"
  install -d -m 0755 "$SBX_LIBEXEC_DIR" "$SBX_UNIT_DIR"
  if [[ -n "$ca" ]]; then
    install -m 0644 "$b/api-ca.crt" "$ca"
    record "janitor $ca"
  else
    rm -f "$SBX_ENV_DIR/janitor-api-ca.crt"
    [[ ! -f "$SBX_ENV_DIR/manifest" ]] || drop_manifest_lines -x -e "janitor $SBX_ENV_DIR/janitor-api-ca.crt"
  fi
  (
    umask 077
    printf 'SBX_API_URL=%s\nSBX_JANITOR_AGE=%s\n' "$url" "$age" >"$SBX_ENV_DIR/janitor.env"
    [[ -z "$ca" ]] || printf 'SBX_API_CA_FILE=%s\n' "$ca" >>"$SBX_ENV_DIR/janitor.env"
  )
  chmod 0600 "$SBX_ENV_DIR/janitor.env"
  install -m 0600 "$b/janitor.token" "$SBX_ENV_DIR/janitor.token"
  install -m 0755 "$SCRIPT_DIR/janitor.sh" "$SBX_LIBEXEC_DIR/sbx-janitor.sh"
  # The installed unit drops the source's comments (they name the default paths) and takes this
  # host's: the validated paths hold no sed metacharacter.
  {
    printf '# Installed by deploy/sbx/install-host.sh --janitor from deploy/sbx/sbx-janitor.service.\n'
    sed -e '/^#/d' -e "s#/etc/sbx#$SBX_ENV_DIR#g" -e "s#/srv/sbx#$SBX_SRV#g" \
      -e "s#/usr/local/libexec#$SBX_LIBEXEC_DIR#g" "$SCRIPT_DIR/sbx-janitor.service"
  } >"$SBX_UNIT_DIR/sbx-janitor.service"
  chmod 0644 "$SBX_UNIT_DIR/sbx-janitor.service"
  install -m 0644 "$SCRIPT_DIR/sbx-janitor.timer" "$SBX_UNIT_DIR/sbx-janitor.timer"
  for v in "$SBX_ENV_DIR/janitor.env" "$SBX_ENV_DIR/janitor.token" "$SBX_LIBEXEC_DIR/sbx-janitor.sh" \
    "$SBX_UNIT_DIR/sbx-janitor.service" "$SBX_UNIT_DIR/sbx-janitor.timer"; do
    record "janitor $v"
  done
  systemctl daemon-reload
  systemctl enable --now sbx-janitor.timer
  log "sbx-janitor.timer enabled (every 15 min); its runs: journalctl -u sbx-janitor -o cat | grep '\"janitor\"'"
}

# Exactly the files the manifest lists as `janitor <path>`; a host whose manifest is gone keeps
# whatever is there, as remove_shared_units does.
uninstall_janitor() {
  local kind path
  systemctl disable --now sbx-janitor.timer || true
  systemctl stop sbx-janitor.service || true
  if [[ -f "$SBX_ENV_DIR/manifest" ]]; then
    while read -r kind path; do
      [[ "$kind" == janitor && -n "$path" ]] || continue
      rm -f "$path"
      drop_manifest_lines -x -e "janitor $path"
      log "removed $path"
    done < <(grep '^janitor ' "$SBX_ENV_DIR/manifest" || true)
  fi
  systemctl daemon-reload
  log "the janitor is removed; workspace data under $SBX_SRV/workspaces is left in place"
}

# The keys of the host bundle's host-agent.env, exactly what setup.sh's write_store_bundles writes, and
# the ones --host-agent manages besides: an existing host-agent.env line with any other key is the
# operator's, and is kept.
HOST_AGENT_BUNDLE_KEYS='SBX_API_URL SBX_HOST_ID SBX_ACTIVE_LIMIT SBX_AGENT_INSTALL BUILD_VM_MEMORY_BOUND'
HOST_AGENT_MANAGED_KEYS="$HOST_AGENT_BUNDLE_KEYS SBX_KERNEL SBX_API_CA_FILE SBX_TEMPLATE_BUILD SBX_INSTALL_HOST"
HOST_AGENT_UNITS='sbx-host-agent.service sbx-host-agent.timer sbx-host-agent-wanted.service sbx-host-agent-wanted.timer sbx-shared-recover.path sbx-shared-recover.service sbx-shared-watch.service'

# check_host_agent_prereqs BUNDLE SRC KERNEL AGENT_INSTALL: every prerequisite of a build host, all the
# missing ones named in one refusal (see the header), before anything is written.
check_host_agent_prereqs() {
  local b="$1" src="$2" kernel="$3" ai="$4" t missing=() tools=()
  [[ -e "$SBX_KVM_DEV" ]] || missing+=("$SBX_KVM_DEV (KVM: a build boots its snapshot in a microVM)")
  for t in podman go firecracker jailer jq curl flock; do
    PATH="$SBX_UNIT_PATH" command -v "$t" >/dev/null 2>&1 || tools+=("$t")
  done
  ((${#tools[@]} == 0)) || missing+=("${tools[*]} on the unit's PATH (SBX_UNIT_PATH=$SBX_UNIT_PATH; link each into /usr/local/bin)")
  [[ -n "$kernel" && -f "$kernel" ]] || missing+=("the guest kernel ${kernel:-(none given: pass --kernel PATH)}")
  [[ -x "$src/deploy/sbx/template-onboarding/template-build.sh" && -x "$src/deploy/sbx/install-host.sh" &&
    -d "$src/remote-worker/cmd/guest-agent" ]] ||
    missing+=("the moca checkout at $src (its deploy/sbx/template-onboarding/template-build.sh, deploy/sbx/install-host.sh and remote-worker/cmd/guest-agent; --src names another)")
  if [[ "$ai" == 1 ]]; then
    [[ -f "$b/worker-defaults.env" ]] || missing+=("$b/worker-defaults.env (SBX_AGENT_INSTALL=1: re-run setup.sh with SBX_TEMPLATE_AUTO_INSTALL=1 and copy the new bundle)")
    [[ -x "$SBX_WORKER_BIN" ]] || missing+=("$SBX_WORKER_BIN (SBX_WORKER_BIN: the microvm-worker the agent's workers run)")
    [[ -x "$SBX_BIN_DIR/moca-egress" ]] || missing+=("$SBX_BIN_DIR/moca-egress (the egress proxy a worker install starts)")
  fi
  ((${#missing[@]} == 0)) && return 0
  {
    echo "deploy/sbx/install-host.sh: this host is not ready to be a template build host; missing:"
    for t in "${missing[@]}"; do echo "  - $t"; done
  } >&2
  DIE_SAID=1
  exit 1
}

install_host_agent() {
  local b="$HOST_AGENT" e="$SBX_ENV_DIR/host-agent.env" line key ai kernel src v ca='' f tmp t0 wbeat at i
  for v in SBX_ENV_DIR SBX_SRV SBX_LIBEXEC_DIR SBX_UNIT_DIR; do
    [[ "${!v}" =~ $PLAIN_PATH_RE ]] || die "$v='${!v}' must be a plain absolute path"
  done
  [[ -f "$b/host-agent.env" && -f "$b/host-agent.token" ]] ||
    die "no $b/host-agent.env and host-agent.token: pass the host bundle directory deploy/sbx/setup.sh wrote (host-agent/<host id>)"
  # Only setup.sh's keys: the token belongs in host-agent.token alone, never an env line.
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" ]] && continue
    key="${line%%=*}"
    [[ " $HOST_AGENT_BUNDLE_KEYS " == *" $key "* && "$line" == *=* ]] ||
      die "$b/host-agent.env has a line setup.sh does not write ($key): re-run deploy/sbx/setup.sh and copy the new bundle"
  done <"$b/host-agent.env"
  [[ "$(<"$b/host-agent.token")" =~ ^[0-9a-f]{64}$ ]] || die "$b/host-agent.token does not hold 64 hex characters: copy the bundle again"
  ai="$(env_value SBX_AGENT_INSTALL "$b/host-agent.env")"
  [[ "$ai" == 0 || "$ai" == 1 ]] || die "SBX_AGENT_INSTALL in $b/host-agent.env must be 0 or 1"
  if [[ -f "$b/api-ca.crt" ]]; then
    grep -q -- '-----BEGIN CERTIFICATE-----' "$b/api-ca.crt" || die "$b/api-ca.crt holds no PEM certificate"
    ca="$SBX_ENV_DIR/host-agent-api-ca.crt"
  fi
  # The kernel: given, or the one a previous install wrote.
  kernel="${KERNEL:-$(env_value SBX_KERNEL "$e")}"
  [[ -n "$KERNEL" || -n "$kernel" ]] || die 'a first install needs --kernel PATH (the guest kernel builds boot)'
  [[ -z "$kernel" || "$kernel" =~ $PLAIN_PATH_RE ]] || die "--kernel '$kernel' must be a plain absolute path"
  src="${AGENT_SRC:-$SBX_SRV/src}"
  [[ "$src" =~ $PLAIN_PATH_RE ]] || die "--src '$src' must be a plain absolute path"
  check_host_agent_prereqs "$b" "$src" "$kernel" "$ai"

  install -d -m 0700 "$SBX_ENV_DIR" "$SBX_ENV_DIR/host-agent" "$SBX_SRV/go" "$SBX_SRV/home"
  install -d -m 0755 "$SBX_LIBEXEC_DIR" "$SBX_UNIT_DIR"
  tmp="$(umask 077 && mktemp "$SBX_ENV_DIR/.host-agent.env.XXXXXX")"
  {
    grep -v '^[[:space:]]*$' "$b/host-agent.env"
    printf 'SBX_KERNEL=%s\n' "$kernel"
    [[ -z "$ca" ]] || printf 'SBX_API_CA_FILE=%s\n' "$ca"
    printf 'SBX_TEMPLATE_BUILD=%s\nSBX_INSTALL_HOST=%s\n' "$src/deploy/sbx/template-onboarding/template-build.sh" "$src/deploy/sbx/install-host.sh"
    # The operator's own lines (any other key, comments too), as they were.
    if [[ -f "$e" ]]; then
      while IFS= read -r line || [[ -n "$line" ]]; do
        key="${line%%=*}"
        [[ "$line" == *=* && " $HOST_AGENT_MANAGED_KEYS " == *" $key "* ]] || printf '%s\n' "$line"
      done <"$e"
    fi
  } >"$tmp"
  chmod 0600 "$tmp"
  mv "$tmp" "$e"
  install -m 0600 "$b/host-agent.token" "$SBX_ENV_DIR/host-agent.token"
  record "host-agent $e"
  record "host-agent $SBX_ENV_DIR/host-agent.token"
  if [[ -n "$ca" ]]; then
    install -m 0644 "$b/api-ca.crt" "$ca"
    record "host-agent $ca"
  else
    rm -f "$SBX_ENV_DIR/host-agent-api-ca.crt"
    drop_manifest_lines -x -e "host-agent $SBX_ENV_DIR/host-agent-api-ca.crt"
  fi
  for f in worker-defaults.env relay-ca.crt; do
    if [[ -f "$b/$f" ]]; then
      install -m 0600 "$b/$f" "$SBX_ENV_DIR/host-agent/$f"
      record "host-agent $SBX_ENV_DIR/host-agent/$f"
    else
      rm -f "$SBX_ENV_DIR/host-agent/$f"
      drop_manifest_lines -x -e "host-agent $SBX_ENV_DIR/host-agent/$f"
    fi
  done
  install -m 0755 "$SCRIPT_DIR/host-agent.sh" "$SBX_LIBEXEC_DIR/sbx-host-agent.sh"
  record "host-agent $SBX_LIBEXEC_DIR/sbx-host-agent.sh"
  install -m 0755 "$SCRIPT_DIR/shared-root.sh" "$SBX_LIBEXEC_DIR/sbx-shared-root.sh"
  record "host-agent $SBX_LIBEXEC_DIR/sbx-shared-root.sh"
  install -m 0755 "$SCRIPT_DIR/migrate-workspaces.sh" "$SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh"
  record "host-agent $SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh"
  # The start gate for the shared workers installed before it (an install without the script wrote
  # none): each worker the manifest lists whose env file's SH_WORKSPACE_SHARED is neither empty nor 0
  # (the agent's and --check's rule, the janitor's fail-safe one). The daemon-reload below loads it;
  # it gates from the worker's next start, which this does not force.
  local wenv wid wsh
  for wenv in "$SBX_ENV_DIR"/workers/*.env; do
    [[ -f "$wenv" ]] || continue
    wid="${wenv##*/}"; wid="${wid%.env}"
    valid_id "$wid" 2>/dev/null || continue
    grep -q "^worker sbx-worker@$wid " "$SBX_ENV_DIR/manifest" 2>/dev/null || continue
    wsh="$(env_value SH_WORKSPACE_SHARED "$wenv")"
    [[ -n "$wsh" && "$wsh" != 0 ]] || continue
    # Written again when there (the current text); said when new.
    if [[ -f "$SBX_UNIT_DIR/sbx-worker@$wid.service.d/shared.conf" ]]; then write_gate_dropin "$wid"; continue; fi
    write_gate_dropin "$wid"
    log "start gate added to the shared worker sbx-worker@$wid: it takes effect at its next start"
  done
  # The installed units drop the source's comments (they name the default paths) and take this
  # host's, as the janitor's do: the validated paths hold no sed metacharacter.
  for f in $HOST_AGENT_UNITS; do
    {
      printf '# Installed by deploy/sbx/install-host.sh --host-agent from deploy/sbx/%s.\n' "$f"
      sed -e '/^#/d' -e "s#/etc/sbx#$SBX_ENV_DIR#g" -e "s#/srv/sbx#$SBX_SRV#g"         -e "s#/usr/local/libexec#$SBX_LIBEXEC_DIR#g" "$SCRIPT_DIR/$f"
    } >"$SBX_UNIT_DIR/$f"
    chmod 0644 "$SBX_UNIT_DIR/$f"
    record "host-agent $SBX_UNIT_DIR/$f"
  done
  systemctl daemon-reload
  # shellcheck disable=SC2086 # two unit names
  systemctl enable --now sbx-host-agent.timer sbx-host-agent-wanted.timer
  log "sbx-host-agent.timer (every 2 min) and sbx-host-agent-wanted.timer (every 15 s) enabled; their runs: journalctl -u sbx-host-agent -u sbx-host-agent-wanted -o cat"
  # The shared root's recovery: inert until a worker files a request (/run/sbx/shared/recover-<id>).
  systemctl enable --now sbx-shared-recover.path
  log "sbx-shared-recover.path enabled: a worker's recovery request runs sbx-shared-recover.service (journalctl -u sbx-shared-recover -o cat)"
  # The stopped-worker watch (plan 4c D11), on a host whose host-agent.env sets SBX_SHARED (the env
  # file it reads): restarted, so a re-run's script is the one that runs. Without it, disabled: the
  # watch would only say it is off.
  if [[ -n "$(env_value SBX_SHARED "$e")" ]]; then
    systemctl enable sbx-shared-watch.service
    systemctl reset-failed sbx-shared-watch.service >/dev/null 2>&1 || true
    t0="$(date +%s)"
    if systemctl restart sbx-shared-watch.service; then
      # The check below needs the restarted watch's first heartbeat (at its first pass, a second or
      # so): waited for, at most 50 polls of 0.2 s; the check says what it finds either way.
      wbeat="$(env_value SBX_SHARED_STATE "$e")"
      wbeat="${wbeat:-/run/sbx/shared}/watch.beat"
      for ((i = 0; i < 50; i++)); do
        at="$(jq -r '.at | numbers' "$wbeat" 2>/dev/null || true)"
        [[ "$at" =~ ^[0-9]+$ ]] && ((at >= t0)) && break
        sleep 0.2
      done
      log "sbx-shared-watch.service started: a shared worker stopped for SBX_SHARED_STOPPED_S has the shared root cut under it (journalctl -u sbx-shared-watch -o cat)"
    else
      log "sbx-shared-watch.service did not start (journalctl -u sbx-shared-watch -o cat): until it runs, the agent reports no stopWatchS and no build moves anywhere"
    fi
  else
    systemctl disable --now sbx-shared-watch.service >/dev/null 2>&1 || true
    log "sbx-shared-watch.service not enabled: $e sets no SBX_SHARED"
  fi
  log "checking the host (host-agent.sh --check):"
  if ! SBX_ENV_DIR="$SBX_ENV_DIR" SBX_SRV="$SBX_SRV" SBX_UNIT_DIR="$SBX_UNIT_DIR" PATH="$SBX_UNIT_PATH" \
    "$SBX_LIBEXEC_DIR/sbx-host-agent.sh" --check; then
    echo "deploy/sbx/install-host.sh: the host agent is installed, but the host is not ready yet: fix what the check names, then run $SBX_LIBEXEC_DIR/sbx-host-agent.sh --check again" >&2
    exit 1
  fi
}

# Exactly the files the manifest lists as `host-agent <path>`, as uninstall_janitor does. The agent's
# state under $SBX_SRV and the workers it installed stay.
uninstall_host_agent() {
  local kind path
  systemctl disable --now sbx-host-agent.timer sbx-host-agent-wanted.timer || true
  systemctl disable --now sbx-shared-recover.path || true
  systemctl disable --now sbx-shared-watch.service || true
  systemctl stop sbx-host-agent.service sbx-host-agent-wanted.service sbx-shared-recover.service || true
  if [[ -f "$SBX_ENV_DIR/manifest" ]]; then
    while read -r kind path; do
      [[ "$kind" == host-agent && -n "$path" ]] || continue
      rm -f "$path"
      drop_manifest_lines -x -e "host-agent $path"
      log "removed $path"
    done < <(grep '^host-agent ' "$SBX_ENV_DIR/manifest" || true)
  fi
  rmdir "$SBX_ENV_DIR/host-agent" 2>/dev/null || true
  systemctl daemon-reload
  log "the host agent is removed; its state under $SBX_SRV (snapshots, records, logs, Go caches) and the workers it installed are left in place"
}

# agent_rollback ID RC: the EXIT trap of an --agent install (see the header). On a failed exit it
# removes what the install wrote for ID, the worker's own part of --uninstall --keep-shared, and exits
# 1. Every step is best effort: a rollback that stops half way would leave the files it was meant to
# remove. Never touches the shared units, moca-egress, the workspace root or the jail.
agent_rollback() {
  local id="$1" rc="$2"
  ((rc == 0)) && return 0
  set +e
  trap - EXIT
  [[ -z "$AGENT_ENABLED" ]] || systemctl disable "sbx-worker@$id.service" || true
  # A half-started unit must not outlive its env file.
  systemctl stop "sbx-worker@$id.service" || true
  systemctl reset-failed "sbx-worker@$id.service" || true
  remove_worker_files "$id"
  systemctl daemon-reload || true
  # A bare `set -e` failure (a step without its own die) printed no reason: say how it ended, so the
  # line before the fixed one is always the reason. And always exit 1, whatever code the step had.
  [[ -n "$DIE_SAID" ]] || echo "deploy/sbx/install-host.sh: install failed (exit $rc)" >&2
  echo "deploy/sbx/install-host.sh: the install of $id failed; everything it wrote for $id is removed (shared units kept)" >&2
  exit 1
}

# remove_worker_files ID: the worker's own files and manifest lines, for --uninstall and agent_rollback.
remove_worker_files() {
  local id="$1"
  systemctl disable --now "sbx-worker@$id.service" || true
  # A stop that hit TimeoutStopSec can leave the worker's VMs in its slice; stopping the slice ends them.
  systemctl stop "sbx-$id.slice" || true
  # The token file is the agent's, at the one path an --agent install accepts: removed by its id,
  # never by a path from the command line.
  # The agent's renewal keeps <id>.token.times beside the token (host-agent.sh): it goes with it.
  rm -f "$SBX_ENV_DIR/workers/$id.env" "$SBX_ENV_DIR/workers/$id-relay-ca.crt" "$SBX_ENV_DIR/workers/$id.token" \
    "$SBX_ENV_DIR/workers/$id.token.times" "$SBX_UNIT_DIR/sbx-$id.slice" "$SBX_UNIT_DIR/sbx-worker@$id.service.d/egress.conf" \
    "$SBX_UNIT_DIR/sbx-worker@$id.service.d/shared.conf"
  rmdir "$SBX_UNIT_DIR/sbx-worker@$id.service.d" 2>/dev/null || true
  # Fixed strings, so worker `a` never takes `ba`'s lines: `@a `, `/a-relay-ca.crt`,
  # `/sbx-worker@a.service.d/` and `agent-installed a ` are not substrings of `@ba `,
  # `/ba-relay-ca.crt`, `/sbx-worker@ba.service.d/` and `agent-installed ba `;
  # `agent-installing a` is matched as the whole line.
  if [[ -f "$SBX_ENV_DIR/manifest" ]]; then
    drop_manifest_lines -e "worker sbx-worker@$id " -e "/$id-relay-ca.crt" -e "agent-installed $id " -e "/sbx-worker@$id.service.d/shared.conf"
    drop_manifest_lines -x -e "agent-installing $id"
  fi
}

uninstall_worker() {
  local id="$1"
  valid_id "$id" || die "not a worker id: $id"
  remove_worker_files "$id"
  log "removed sbx-worker@$id"
  remove_legacy_jail "$id"
  if [[ -n "$KEEP_SHARED" ]]; then
    [[ ! -f "$SBX_ENV_DIR/manifest" ]] || grep -q '^worker ' "$SBX_ENV_DIR/manifest" ||
      log "kept the shared units, moca-egress and its credential injection (--keep-shared): no worker is left; a plain --uninstall $id removes them"
  else
    remove_shared_units
  fi
  systemctl daemon-reload
  log "left in place: $SBX_SRV/workspaces/$id and $(jail_dir "$id") (workspace data; remove by hand when no sandbox needs it)"
  [[ -z "$SBX_SHARED" ]] ||
    log "left in place: $SBX_SHARED/workspaces/$id (shared workspace data: do not remove it by hand while another host may serve worker $id)"
}

main() {
  parse_args "$@"
  [[ -n "${SBX_SKIP_ROOT_CHECK:-}" || "$(id -u)" == 0 ]] || die 'must run as root'
  local modes=0 m
  for m in "$BUNDLE" "$AGENT_DIR" "$UNINSTALL" "$JANITOR" "$UNINSTALL_JANITOR" "$EGRESS_BUNDLE" "$UNINSTALL_EGRESS" "$EGRESS_CA_OUT" "$HOST_AGENT" "$UNINSTALL_HOST_AGENT"; do [[ -z "$m" ]] || modes=$((modes + 1)); done
  ((modes <= 1)) || die 'one of BUNDLE_DIR, --agent, --uninstall, --janitor, --uninstall-janitor, --egress, --uninstall-egress, --egress-ca-out, --host-agent or --uninstall-host-agent at a time'
  [[ -z "$KERNEL$AGENT_SRC" || -n "$HOST_AGENT" ]] || die '--kernel and --src go with --host-agent'
  [[ -z "$KEEP_SHARED" || -n "$UNINSTALL" ]] || die '--keep-shared goes with --uninstall'
  [[ -z "$FORCE" || -n "$BUNDLE" || -n "$AGENT_DIR" ]] || die '--force goes with BUNDLE_DIR or --agent'
  [[ -z "$TOKEN_FILE" || -n "$AGENT_DIR" ]] || die '--token-file goes with --agent'
  [[ -z "$AGENT_DIR" || -n "$TOKEN_FILE" ]] || die '--agent needs --token-file (the token file the host agent wrote)'
  [[ -z "$NO_WAIT" || -n "$BUNDLE" || -n "$AGENT_DIR" ]] || die '--no-wait goes with BUNDLE_DIR or --agent'
  if [[ -n "$UNINSTALL" ]]; then uninstall_worker "$UNINSTALL"; return; fi
  if [[ -n "$UNINSTALL_JANITOR" ]]; then uninstall_janitor; return; fi
  if [[ -n "$JANITOR" ]]; then install_janitor; return; fi
  if [[ -n "$UNINSTALL_HOST_AGENT" ]]; then uninstall_host_agent; return; fi
  if [[ -n "$HOST_AGENT" ]]; then install_host_agent; return; fi
  if [[ -n "$EGRESS_CA_OUT" ]]; then
    [[ "$SBX_ENV_DIR" =~ $PLAIN_PATH_RE ]] || die "SBX_ENV_DIR='$SBX_ENV_DIR' must be a plain absolute path"
    ensure_host_ca
    printf '%s\n' "$(EGRESS_CRED_DIR)/ca.crt"
    return
  fi
  if [[ -n "$UNINSTALL_EGRESS" ]]; then uninstall_egress_credentials; return; fi
  [[ "$SBX_ATTACH_TIMEOUT" =~ ^[1-9][0-9]*$ ]] ||
    die "SBX_ATTACH_TIMEOUT='$SBX_ATTACH_TIMEOUT' must be a whole number of seconds, at least 1"
  # At least 1: the hold must outlast the worker's first reconnect backoff (at most 750ms), or a
  # refused token's attached -> stream ended -> attached cycle could fall outside the window.
  [[ "$SBX_ATTACH_SETTLE" =~ ^[1-9][0-9]*$ ]] ||
    die "SBX_ATTACH_SETTLE='$SBX_ATTACH_SETTLE' must be a whole number of seconds, at least 1, to outlast the worker's first reconnect backoff (at most 750ms)"
  [[ "$MOCA_EGRESS_READY_TIMEOUT" =~ ^[1-9][0-9]*$ ]] ||
    die "MOCA_EGRESS_READY_TIMEOUT='$MOCA_EGRESS_READY_TIMEOUT' must be a whole number of seconds, at least 1"
  if [[ -n "$EGRESS_BUNDLE" ]]; then install_egress_credentials; return; fi
  valid_read_ahead "$SBX_READ_AHEAD_KB" ||
    die "SBX_READ_AHEAD_KB='$SBX_READ_AHEAD_KB' must be a whole number of KiB from 0 (leave the device alone) to 16384"
  valid_sampler_interval "$SBX_SAMPLER_INTERVAL_S" ||
    die "SBX_SAMPLER_INTERVAL_S='$SBX_SAMPLER_INTERVAL_S' must be whole seconds from 5 to 3600, or 0 (no host sampler)"
  [[ "$SBX_WORKER_AT_BOOT" =~ ^[01]$ ]] ||
    die "SBX_WORKER_AT_BOOT='$SBX_WORKER_AT_BOOT' must be 1 (start the worker at boot, the default) or 0 (do not; under a host agent)"
  [[ -n "$BUNDLE" || -n "$AGENT_DIR" ]] || die 'usage: install-host.sh BUNDLE_DIR --snapshot IMAGE [--budget-mb N] [--no-egress] [--force] [--no-wait] | --agent DIR --token-file PATH --snapshot IMAGE [--budget-mb N] [--no-egress] [--force] [--no-wait] | --uninstall ID [--keep-shared] | --janitor DIR | --uninstall-janitor | --egress DIR | --uninstall-egress | --egress-ca-out | --host-agent DIR [--kernel PATH] [--src DIR] | --uninstall-host-agent'
  if [[ -n "$AGENT_DIR" ]]; then validate_agent_worker; else validate_worker; fi
  [[ -n "$NO_EGRESS" ]] || install_egress
  install_units
  install_read_ahead
  install_sampler
  install_worker
}

main "$@"
