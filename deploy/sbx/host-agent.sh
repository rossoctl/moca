#!/usr/bin/env bash
# deploy/sbx/host-agent.sh -- sbx-host-agent, a KVM host's template agent
# (docs/specs/2026-11-03-template-lifecycle-and-provenance-design.md §6.1). One run is one poll:
# report the inventory, claim queued builds, build each with template-build.sh, report the outcome;
# then start and stop installed workers as the control plane wants (§6.3), and remove the retired
# builds it names (§6.1 step 7: the worker uninstalled, the snapshot and its record deleted). The
# control plane registers or rejects a built build by policy (§8.2) and decides what runs; nothing
# here does.
#
# Workers (docs/specs/2026-12-04-self-serve-templates-without-an-operator-design.md §4): with
# SBX_AGENT_INSTALL=1 the agent installs each `run` worker it does not have itself: it gets a worker
# token from the control plane (POST /v1/hosts/<id>/workers/<worker>/token), writes it 0600 to
# $SBX_ENV_DIR/workers/<worker>.token, and runs install-host.sh --agent with the host bundle
# (SBX_AGENT_BUNDLE) and its own template record's snapshot; it renews each such token at half its
# life. Its builds are then named from their handle (template-build.sh --build-tag), the name the
# token is issued for. With SBX_AGENT_INSTALL=0 (the default) it installs nothing: a registered
# build's worker is installed by an operator (install-host.sh, from the template record
# template-build.sh wrote, with its relay token from setup.sh), and a wanted build whose worker is not
# installed is reported `refused` (with why and a code). An operator's worker is never installed
# over or re-tokened, only started and stopped.
#   - Installed means its env file exists and the manifest has no `agent-installing <id>` line, or
#     also its `agent-installed <id> ...` line (install-host.sh's); anything less is installed again.
#   - An install takes one of the SBX_START_CONCURRENCY start slots, and is reported `installed`, then
#     `attached`; the snapshot is the one in this host's own record of the build and worker (none:
#     `refused`, no_record). A 403 worker_tokens_off is `refused` (worker_tokens_off), no install.
#   - A failed install (a token refused, or install-host.sh's own last error line, redacted) is
#     reported `install_failed` and retried no sooner than 300 s later: $SBX_SRV/install-failed/<id>
#     (0600, `<epoch s>\t<reason>`), removed on a successful install and on the build's removal.
#   - A 403 forbidden token answer (the worker id is not named from its build's handle, W.id, as for
#     a digest-named build, or this host's last inventory does not hold the build) is no install
#     failure: no install, `refused` with code not_agent_installable and the control plane's message
#     (redacted, at most 500 characters), and the same 300 s back-off file (reason
#     `token refused: 403 forbidden: <message>`), so a reason that clears is retried.
#   - With SBX_AGENT_INSTALL=1, a worker installed with another worker-defaults.env than the bundle's
#     now (the sha256 on its `agent-installed <id> <sha>` line) is installed again with --force
#     (reinstall_stale), as a start (a start slot, `attached`): install-host.sh restarts it. Its unit
#     not running, only when it is in `run` (the start loop leaves it to the reinstall); one not
#     wanted is left alone. Its unit running, only once it drained (drain-if-idle, below), then
#     stopped and reinstalled in the same run; a busy one is left for a later run. A failed reinstall
#     (install-host.sh rolls it back to nothing) is install_failed, with the install back-off, and
#     `detached` for the stop it made: the worker is installed again as any missing one is.
#   - Beside each token, <id>.token.times (0600): `<issuedAt> <expiresAt>`, epoch seconds. Renewal is
#     due at half that life (now, with no such file); a refusal keeps the old token, in an error line.
#     A 403 or 404 refusal (worker tokens off, forbidden, a build no longer issued for) is said once
#     per worker until the answer changes: $SBX_SRV/renew-refused/<id> holds the answer said
#     (`<status> <code>`), removed by a renewal or another answer; no answer is said every run.
#   - Renewal is not an install: it runs whatever SBX_AGENT_INSTALL says, and the install bounds
#     (SBX_AGENT_INSTALL_ONLY, SBX_AGENT_EGRESS, SBX_AGENT_MAX_GUEST_MB) are not checked for it.
#     Turning installs off, or tightening a bound, stops new installs and reinstalls only: a running
#     agent-installed worker keeps its token renewed and keeps running. SBX_AGENT_RENEW=0 stops the
#     renewals (#1212): each agent-installed worker's token then lapses at its expiry
#     (SH_WORKER_TOKEN_TTL_SECONDS on the control plane), and the relay, which checks it at attach,
#     refuses the worker's first attach after that.
#
# Egress credentials (#923): on a host where install-host.sh --egress turned them on (its drop-in
# exists), a claimed spec with egress true is built with --egress-ca and the host's CA, so the
# snapshot trusts this host's TLS interception and install-host.sh's CA check passes. The CA is part
# of the build's identity (its manifest hash). With credentials on and no CA file, the build is
# reported failed rather than built into a snapshot the worker install would refuse.
#
#   sudo deploy/sbx/host-agent.sh --once          one poll (the unit's timer runs it)
#   sudo deploy/sbx/host-agent.sh --wanted-only   the inventory and the wanted state only: no claim,
#                                                 no build (sbx-host-agent-wanted's timer, every 15 s,
#                                                 so an activation waits seconds, not behind a build);
#                                                 then the egress step below
#   sudo deploy/sbx/host-agent.sh --check         is this host ready to build templates? (#1143) One
#                                                 line per item, ok, warn or FAIL, and exit 1 on any
#                                                 FAIL. Run outside the unit (install-host.sh
#                                                 --host-agent runs it last), it reads
#                                                 $SBX_ENV_DIR/host-agent.env itself, as systemd's
#                                                 EnvironmentFile would (KEY=VALUE lines, never
#                                                 sourced; a variable already set wins), and takes the
#                                                 unit's defaults for what the unit sets. It checks
#                                                 SBX_KVM_DEV (default /dev/kvm), podman, go,
#                                                 firecracker and jailer on the units' PATH
#                                                 (SBX_UNIT_PATH, default systemd's; not the caller's),
#                                                 the agent's settings
#                                                 (the checks every run makes), that the control plane
#                                                 answers and accepts the host's token (through the
#                                                 read-only blob route: a GET of an unknown digest,
#                                                 404 once the bearer is accepted, writes nothing),
#                                                 free disk against SBX_DISK_FLOOR_GB and a registry
#                                                 login for SBX_REGISTRY (warnings: the agent then
#                                                 claims nothing, and says so), with SBX_AGENT_INSTALL=1
#                                                 install-host.sh, SBX_WORKER_BIN and moca-egress (with
#                                                 0 and an auto-install bundle's worker-defaults.env,
#                                                 a warning: this host installs no worker),
#                                                 BUILD_VM_MEMORY_BOUND (ok at required, a warning
#                                                 otherwise) and whether this host can bound its build
#                                                 VMs (cgroup v2 with the memory controller, and a
#                                                 trial delegated scope in sbx.slice: a FAIL at
#                                                 required, a warning otherwise), and whether the two
#                                                 timers run (a warning). The token is never printed.
#                                                 It writes nothing, but for the trial scope: that
#                                                 probe needs root (not root, it is skipped with a
#                                                 warning), is bounded at 10 s, and on a host with no
#                                                 worker yet leaves an empty transient sbx.slice, which
#                                                 the first worker install takes over (#1320).
#
# The wanted state (GET /v1/hosts/<id>/wanted): `run` lists the leased builds placed on this host,
# `stop` the ones it holds with no lease and no live sandbox (or that another host is placed on). The
# agent stops each `stop` worker whose unit is active, then starts each `run` worker whose
# sbx-worker@<id> unit is installed and not active, reporting each start (`attached`), refusal
# (`refused`, with why and a code) and stop (`detached`) to POST /v1/hosts/<id>/workers/report. `remove` lists
# the retired builds it holds with no live sandbox (each also in `stop`, so a running worker is
# stopped first): see removal(), reported `removed`. `publish`, `unpublish` and `copy` (host failover
# §5, on a host with SBX_SHARED, whose inventory then says `limits.shared`): see distribution(), in
# --once runs only and outside this lock; the inventory's `copying` lists the copies in progress.
# With SBX_SHARED the inventory also carries `fence` (host failover §6.4): the terms a takeover of
# this host's workspaces is bounded by, the Ceph session settings (SBX_CEPH_*) and the worker's own
# (microvm-worker -fence-times); see fence_report().
#
# The shared root's gate (host failover §6.7, plan 4b D8-D11), with SBX_SHARED. sbx-shared-root.sh
# (deploy/sbx/shared-root.sh, installed beside this script; SBX_SHARED_ROOT_SCRIPT names another)
# recovers the shared mount after a fence and keeps its state in /run/sbx/shared (tmpfs).
#   - Every inventory first runs its `check`, which opens the gate (/run/sbx/shared/ok) on a mounted
#     root that probes healthy, or asks the recovery unit to remount one that does not. It runs in a
#     transient scope of its own (systemd-run --scope, sbx-shared-check-<epoch>-<pid>-<n>.scope): a
#     probe the script abandons in D state on a dead mount stays in that scope, never in this unit's
#     cgroup, so it cannot hold this oneshot in `deactivating`, nor the timer's next run behind it.
#     While such a scope is still active, no other check runs (one error line each time): one stuck
#     probe per host at most. Its output goes to a file, never a pipe, so a stuck child does not hold
#     the run either; its JSON lines are passed through. A failed check is an error line, and the gate
#     is left as it was. With no systemd-run on PATH the check runs as it is, said once per boot.
#   - The inventory then carries `sharedRoot`, the script's `status`: {state: ok|recovering|stale|
#     unreachable, since, reason (when not empty)}. A status that fails, prints anything else (its
#     `unknown` too: no check has written a state), or no script, is sent as {state: unknown, since:
#     now, reason}, with an error line: never left out, so the control plane can tell it from an older
#     agent, and an unknown shared root is never a failover target. Nothing here writes or clears a
#     state: `stale` holds until a reboot, and is reported while it holds.
#   - The start gate: while status (read again at each activation) says anything but ok, a shared
#     worker (its env file's SH_WORKSPACE_SHARED neither empty nor 0; a worker not installed yet would
#     be) is neither started, nor installed (an install writes the shared root), nor reinstalled; a
#     running one is left to the recovery, which stops it. An unshared one is started whatever the
#     state. A start that returns with the unit inactive (its ExecCondition found the gate closed
#     since the status was read) is held too, not reported attached. Held workers are said in one
#     `held` line per state (.agent-held in the script's state directory, tmpfs, keeps the state last
#     said; ok removes it), counted in the summary ("sharedHeld") and never reported to the control
#     plane, which reads sharedRoot. The worker's drop-in (install-host.sh: ExecCondition=/usr/bin/test
#     -e /run/sbx/shared/ok, RestartPreventExitStatus=76) holds every other start too, systemd's own
#     auto-restart included. With ok, the first run starts them.
#
# Preemption (docs/specs/2026-12-04-self-serve-templates-without-an-operator-design.md §7.3): the
# wanted answer's `preempt` lists personal workers the control plane asks this host to stop to make
# room for a system-wide build (`for`). The control plane asks only a host whose inventory's limits
# say `preempt: true`, as this agent's do unless SBX_AGENT_PREEMPT=0 (then `preempt: false`, and any
# entry it is sent anyway is refused, below). After the stops and before the starts, the agent asks each
# listed worker whose unit is active, over its control socket (curl --unix-socket
# /run/sbx/workers/<id>/control.sock POST /drain-if-idle), to drain if it runs no command and no
# lease-mode VM. Only a worker that answers
# {"drained":true} is stopped, reported `detached` with reason `preempted`; any other answer, no
# socket, an error or a timeout is `preempt_refused` with code busy, and nothing is stopped. A drained
# worker whose stop fails is `preempt_refused` too (an error line): its drain undoes itself after
# 30 s. A worker stopped for preemption is not started again in the same run (the answer still lists
# it in `run`). A control plane that sends no `preempt` asks nothing. With SBX_AGENT_PREEMPT=0 every
# entry is `preempt_refused` (code busy, the reason naming the setting): no drain-if-idle, no stop.
# Readiness is the relay's attached record; a refusal with a code can make a placed build read
# unavailable.
#
# The maintenance drain (host failover §6.5, plan 4c D5): the inventory's limits say `drain: true`,
# so a draining control plane lists in the wanted answer's `drain` each build it moves off this host.
# After the stops and before preemption, the agent asks each one's worker to drain (POST /drain on its
# control socket) every run until it answers drained, stops it, checks the stop (Result success,
# ExecMainStatus 0, NRestarts as when first asked, its unit and pool-N cgroups empty) and only then
# reports `released`; anything else is `drain_failed`, said once, and never a release. A worker with a
# drain file ($SBX_SRV/drain/<worker>) that is back in `run` is undone (DELETE /drain) or stopped and
# started again. A worker in both `preempt` and `drain` is drained, not preempted. The whole of it is
# in the comment before drain_ctl().
#
# The migration (host failover plan 5, D8, D10, D12): the inventory's limits say `migrate: true` (only
# while the move script is there and executable: without it the old worker would be drained and left
# stopped; final review Minor 7), so a control plane may list in the wanted answer's `migrate` a declared static worker of this host to move
# into a store build's worker (its replica). The agent drains the old worker over its control socket
# (unshared), stops, disables and checks it, and only then, in the --once unit, moves its workspaces
# into the replica's shared root with migrate-workspaces.sh (SBX_MIGRATE_SCRIPT; a rename, or a verified
# copy across filesystems, journaled and reversible), and reports `migrated` (never restarting the
# replica, which may serve other sandboxes); any failure before that moves the keys back and starts the old worker again. An
# undo moves exactly the migrated keys back. The whole of it is in the comment before mig_entries().
#
# A lock ($SBX_SRV/.activation.lock, flock) keeps a build poll and a --wanted-only run from applying
# the wanted state at once: the one that does not get it skips, saying so.
#
# The egress step, in --wanted-only runs only: it READS moca-egress's journal and posts
# the proxy's audit events, with no field added, removed or changed, to POST /v1/hosts/<id>/egress, where each event
# lands in its sandbox's egress log. It never touches moca-egress (no start, stop, restart or config):
# a failed post changes nothing on the host's egress, it only leaves the journal cursor where it was.
#   - Off when `systemctl is-active moca-egress.service` does not say active (a --no-egress host, none
#     installed, or a reused moca-egress not started): then no journal read, no post, no cursor file.
#     Active, not enabled: install-host.sh reuses a moca-egress.service another install owns (a P6
#     worker's) without enabling it, and that install may start it for a while only; what matters is
#     that a proxy serves this host's workers now. A read, so the agent still never acts on moca-egress.
#   - Only this host's sandboxes' events leave it: the wanted state's `egressSids` (the workspace keys
#     of the sandboxes on its workers, live or just ended) is the list, and an event whose sid is not in
#     it (a Moca P6 session's, served by the same proxy) is not sent, only counted (egressNotOurs).
#     An audit_dropped report (a count, no sid) is sent. A control plane whose wanted state has no
#     egressSids (older than openapi 1.14.0) gets nothing: an error line, no journal read, the cursor kept.
#     The list comes from activation()'s read of the wanted state; a run whose activation was skipped
#     for the lock reads it once itself. That read comes before the journal read, so a sandbox created
#     in between would be missing from it: a batch with any sid not in the list reads the wanted state
#     again, after the journal read, and is selected with both lists (one request per such batch), so
#     the first events of a new sandbox are not passed over. If that read fails, nothing is sent and
#     the cursor stays.
#   - A time budget: no new batch is started 120 s (EGRESS_BUDGET_S) after the step began, so slow
#     posts never hold the wanted unit (TimeoutStartSec 5 min) and its activations; the cursor stays at
#     the last batch taken, and the next run goes on from there.
#   - The cursor is $SBX_SRV/egress.cursor (0600), the journal position after the last event the
#     control plane took. With none, the step starts at this boot's first entry.
#   - Batches of up to 1000 journal entries, at most 10 per run, read with --all (without it a field
#     over 4096 bytes comes out null); a non-event line (the proxy's own log) is skipped, and an entry
#     whose MESSAGE is not text (not UTF-8: an array of bytes) is an error line, as it cannot be read. A batch is saved to $SBX_SRV/egress.pending.json (0600) before it is posted and re-sent
#     unchanged until it is taken, so a retry repeats its cursor and the control plane, idempotent by
#     (host, cursor), never stores it twice.
#   - A post that fails (the control plane down, a 5xx, or a 404 from one without the route) is an error
#     in the summary; the cursor stays, and the next run retries.
#   - A batch the control plane refuses as malformed (400 invalid_request or invalid_json) would fail
#     every retry, so it is moved to $SBX_SRV/egress.rejected/<UTC time>-<pid>.json (0600), the cursor
#     moves past it, and the error names the file: nothing is lost silently, and shipping goes on.
#   - A stale cursor is an error. journalctl itself fails only on a cursor it cannot parse: one whose
#     entry was vacuumed resumes at the nearest kept entry, and another machine's falls back to time
#     and reads across boots, both with exit 0 (the second could re-send entries the control plane
#     cannot tell from new ones). So before its first read the step checks that the cursor still
#     names an entry (journalctl --cursor prints that entry first); if not, or if journalctl fails
#     on it, the cursor is kept as $SBX_SRV/egress.cursor.stale and the step restarts from this boot.
#     Entries rotated away before they were sent are lost with the journal; the error says so.
#     Entries it already sent are not sent again: beside the cursor, $SBX_SRV/egress.mark (0600) keeps the last sent
#     entry's _BOOT_ID and __MONOTONIC_TIMESTAMP. From the restart ($SBX_SRV/egress.catchup) until the
#     first entry past the mark, an entry of that boot at or before it is skipped (egressSkipped).
#     Without a mark, a restart re-sends this boot's entries, which the control plane would store twice
#     (its replay check is by cursor, and re-read entries come with new batch cursors): that is an
#     error line of its own, never silent. Entries of an earlier boot after the stale cursor that are
#     still in the journal are not read (-b is this boot only).
#   - A journal read never stalls the run: each one (the cursor check and the batch reads) runs with
#     SIGPIPE back at its default and is bounded by SBX_AGENT_JOURNAL_TIMEOUT_S (see jctl). A read
#     stopped at the bound (or by a signal) is an error line, never the run's end, and never makes the
#     cursor stale: a full batch is used, a short one is read again next run; a cursor check stopped
#     before it named the entry keeps the cursor and skips the step this run.
#
# Run it through the unit (systemctl start sbx-host-agent.service): the unit loads host-agent.env; a
# bare run sees none of it and refuses (SBX_API_URL). Installed outside the tree, it needs
# SBX_TEMPLATE_BUILD (the unit sets it to /srv/sbx/src/...).
#
# Environment (the unit sets it from /etc/sbx/host-agent.env):
#   SBX_API_URL              https://<api host>, the control plane
#   SBX_HOST_ID              this host's id, as in the control plane's SH_TEMPLATE_HOSTS
#   SBX_HOST_TOKEN_FILE      default $SBX_ENV_DIR/host-agent.token: SH_HOST_TOKEN_<ID>, 64 hex, alone
#                            in a 0600 file owned by the running user
#   SBX_KERNEL               the guest kernel template-build.sh boots (its --kernel)
#   SBX_API_CA_FILE          optional; the CA to verify the API Route with
#   SBX_SRV                  default /srv/sbx: snapshots under $SBX_SRV/snapshots, records under templates/
#   SBX_ENV_DIR              default /etc/sbx
#   SBX_UNIT_DIR             default /etc/systemd/system: where install-host.sh put moca-egress's
#                            credentials drop-in (read only, to tell whether egress credentials are on)
#   SBX_DISK_FLOOR_GB        default 60: no build is claimed below this much free disk on $SBX_SRV
#                            (template-build.sh's own refusal)
#   SBX_BUILD_CONCURRENCY    default 1 (1-4): builds claimed per poll
#   SBX_ACTIVE_LIMIT, SBX_IDLE_LIMIT_S   reported to the control plane in the inventory's limits;
#                            default 0. SBX_ACTIVE_LIMIT is the most workers the host runs at once:
#                            0 places NO worker here (setup.sh's bundle sets 8, SBX_HOST_ACTIVE_LIMIT).
#                            SBX_IDLE_LIMIT_S 0: a lease's default length is 3600 s
#   SBX_MEM_FLOOR_MIB        optional; the memory the control plane never places workers into
#                            (memory-aware placement): a whole number of MiB, at least 1. Unset: 10%
#                            of MemTotal, at least 4096. The inventory reports the effective floor
#                            (memFloorMib)
#   SBX_MEM_PRESSURE_LIMIT   default 10: while memory PSI `full avg10` (a percentage) is above it, the
#                            host takes no new start (what it runs is kept); a number, more than 0,
#                            at most 100, up to two decimals
#   SBX_START_CONCURRENCY    default 4: at most this many workers STARTING at once (started, not yet
#                            attached to the relay: the start limit, §6.5); a whole
#                            number, at least 1 (0 is refused). Not SBX_ACTIVE_LIMIT, which caps running ones
#   SBX_START_WINDOW_S       default 300: with a control plane that sends no `starting` (older than
#                            openapi 1.13.0), a worker this agent started less than this many seconds ago,
#                            whose unit is active and which is still wanted, counts as starting. With
#                            `starting`, the most a listed worker counts as starting: past it, it is
#                            stuck (an error line each run) and holds no start slot
#   SBX_IDLE_GRACE_S         default 0 (off): how long the control plane keeps a released build's running
#                            worker before it is stopped (the idle grace); a whole number
#                            of seconds, at most 86400 (a day), without a leading zero. Reported in the
#                            inventory's limits (idleGraceSeconds); the control plane decides the grace
#   SBX_TEMPLATE_BUILD       default <repo>/deploy/sbx/template-onboarding/template-build.sh (a test seam)
#   SBX_INSTALL_HOST         default <repo>/deploy/sbx/install-host.sh: the retired builds' removal runs
#                            its --uninstall (the units set it to /srv/sbx/src/..., as SBX_TEMPLATE_BUILD)
#   BUILD_VM_MEMORY_BOUND    empty, auto, required or off: build-snapshot.sh's, passed through
#                            template-build.sh unchanged (empty is its default, auto). setup.sh's
#                            bundle sets required (#1320): a build whose VMs cannot be memory-bounded
#                            fails before any VM starts (bound_refused) rather than running them
#                            unbounded with a warning. Another value is refused at the start
#   SBX_REGISTRY             optional; template-build.sh --registry. With it set, no build is claimed
#                            until REGISTRY_AUTH_FILE (default /run/containers/0/auth.json) holds a
#                            login for it. Its sha256 (lower-cased) goes in the inventory as
#                            registrySha256, never its name: the control plane then recognises an
#                            image written with this registry's host as one of its own and stores
#                            it without the host, which is the only form a record may carry (#1141)
#   SBX_AGENT_REPORT_REGISTRY 0 or 1, default 1 (as before; empty is the default too): 0 leaves
#                            registrySha256 out of the inventory even with SBX_REGISTRY set, for a
#                            host that would rather not send an unsalted hash of its registry host,
#                            which a reader of host state can match offline against guessed names
#                            (#1215). The trade-off: the control plane then no longer recognizes an
#                            image written with this host's registry, and refuses it as before #1141,
#                            with the hint to write it without the host. Nothing else changes:
#                            SBX_REGISTRY still feeds template-build.sh --registry and the login gate
#   SBX_AGENT_PREEMPT        0 or 1, default 1 (as before; empty is the default too): 0 opts this host
#                            out of preemption (#1211): the inventory's limits say `preempt: false`,
#                            so the control plane never asks it to stop a worker, and an entry it is
#                            sent anyway is refused (`preempt_refused`), nothing stopped. The
#                            trade-off: a system-wide build that only this host could make room for
#                            is not placed here, and waits for room elsewhere
#   SBX_SYS_ROOT             default /: where /proc and /sys/fs/cgroup are read from (a test seam)
#   SBX_CHECK_EUID           default `id -u`: the user --check takes itself to run as, root (0) or
#                            not, for its trial scope (a test seam)
#   SBX_AGENT_INSTALL        0 or 1, default 0: 1 installs the `run` workers this host lacks (see
#                            Workers above), builds with --build-tag, and reports agentInstall true in
#                            the inventory's limits; 0 installs none, as an older agent
#   SBX_AGENT_BUNDLE         default $SBX_ENV_DIR/host-agent: the host bundle setup.sh writes
#                            (worker-defaults.env, relay-ca.crt), passed to install-host.sh --agent.
#                            SBX_AGENT_INSTALL=1 without a readable worker-defaults.env in it is refused
#   SBX_AGENT_INSTALL_ONLY   optional: the templates whose workers the agent may install, as template
#                            ids (comma or space separated); empty names none. Unset (or `*`): any, as
#                            before. A host shared with other work names its own
#   SBX_AGENT_EGRESS         0 or 1, default 1 (as before): 0 installs no worker whose template record
#                            asks for egress (its `egress` not false), so an agent install never reuses,
#                            starts or writes a moca-egress.service; 1 installs them, as install-host.sh
#                            does. A host that serves no egress template sets 0
#   SBX_AGENT_MAX_GUEST_MB   optional, a whole number of MiB, at least 128: the agent installs no worker
#                            whose template record's guest_ram_mb is larger (or missing)
#   Each of the three refuses an install before any token is asked for: reported `refused` with code
#   not_agent_installable (the control plane reads it not_installed), the reason naming the setting.
#   None of them, nor SBX_AGENT_INSTALL=0, stops the renewal of a token already issued (below).
#   SBX_AGENT_RENEW          0 or 1, default 1 (as before; empty is the default too): 0 renews no worker
#                            token (#1212), so a host can be drained of agent-installed workers: each
#                            is refused at its first attach after its token's expiry. It never starts
#                            an install; 1 renews them at half life, whatever SBX_AGENT_INSTALL and
#                            the bounds say
#   SBX_AGENT_WANTED_WAIT_S  0 to 25, default 0 (as before; empty is the default too): above 0, a
#                            --wanted-only run long-polls (#1281). After applying the wanted state it
#                            sends a held read (GET …/wanted?wait=N&since=<the version it applied>),
#                            which the control plane answers as soon as the wanted state changes or
#                            after N seconds, then reports its inventory and applies the state again,
#                            for SBX_AGENT_WANTED_LOOP_S; so an activation is applied within a second
#                            or two, not at the next 15 s tick. The held read only wakes the run: the
#                            state is read again under the activation lock, so a build poll is never
#                            locked out by a held request. A control plane that does not long-poll
#                            (no `version` in its answer) or a failed held read ends the loop: the
#                            timer runs it again as before. The host stays outbound-only.
#   SBX_AGENT_WANTED_LOOP_S  30 to 240, default 210: how long one --wanted-only run keeps long-polling
#                            before it exits and the timer starts the next (under the unit's 5 min
#                            TimeoutStartSec, with a held read's wait and an apply to spare)
#   SBX_AGENT_JOURNAL_TIMEOUT_S  1 to 3600, default 60 (empty is the default too): the bound on one
#                            journal read of the egress step (its cursor check too); see the egress
#                            step above
#   SBX_AGENT_MIGRATE_BUDGET_S  60 to 7200, default 1800 (empty is the default too): how long one
#                            --once run's migration step moves workspaces (migrate-workspaces.sh
#                            --budget) before it leaves the rest to the next run; never past what is
#                            left of the --once unit's own TimeoutStartSec (2 h), less 300 s
#   SBX_MIGRATE_SCRIPT       default sbx-migrate-workspaces.sh beside this script (install-host.sh
#                            --host-agent installs it), or migrate-workspaces.sh in a checkout
#   SBX_CEPH_SESSION_TIMEOUT_S, SBX_CEPH_SESSION_AUTOCLOSE_S  optional, whole numbers of seconds, at
#                            least 1: the CephFS MDS session_timeout and session_autoclose of the
#                            file system SBX_SHARED is on, as the operator read them there
#   SBX_CEPH_BLOCKLIST_ON_TIMEOUT  optional, 1 or 0: whether that cluster blocklists a client whose
#                            session times out (mds_session_blocklist_on_timeout)
#                            The three are reported, with SBX_SHARED, in the inventory's `fence`; an
#                            unset one is left out of it, and a host that has not set all three gets
#                            no failover (host failover §6.4)
#   SBX_SHARED_FSTAB         optional, with SBX_SHARED: the fstab file sbx-shared-root.sh remounts the
#                            shared root from after a fence (plan 4b D10): a plain absolute path to a
#                            file of mode 0600 owned by the running user, with exactly one entry, of
#                            type ceph, whose mount point holds SBX_SHARED. Only its mount point and
#                            type are read here, never its key
#   SBX_SHARED_STALE_S       45 to 600, default 60 (above the worker unit's TimeoutStopSec=30 and a
#                            margin: a shared worker's ordinary stop is never read as stale, a
#                            reboot); SBX_SHARED_PROBE_S and SBX_SHARED_CUT_S 1 to 30,
#                            default 10 and 30; SBX_SHARED_MOUNT_S 1 to 120, default 120;
#                            SBX_SHARED_RETRY_S 0 to 3600, default 60; SBX_SHARED_PROBE_FAIL_S 0 to
#                            600, default 20 (how long an open gate's probe fails before the check
#                            closes it): sbx-shared-root.sh's bounds
#                            (empty is the default), checked here with its ranges, whole seconds
#                            without a leading zero, but for 0 for the probe, cut and mount bounds: the
#                            script takes 0 as its own test seam ("has fired by the first check"),
#                            which in production would abandon every probe, cut or mount at once and
#                            end every recovery stale. This agent's tests mock the script, so it
#                            refuses 0 for all three, as --check (and so install-host.sh --host-agent)
#                            does
#   SBX_SHARED_STOPPED_S     2 to 30, default 10 (empty is the default): how long a shared worker
#                            stays stopped (SIGSTOP, a debugger, a frozen cgroup) before the
#                            stopped-worker watch (sbx-shared-watch.service, plan 4c D11) cuts the
#                            shared root under it; its bound, this plus 10 (twice the heartbeat's
#                            5 s freshness window), is the inventory's fence.stopWatchS, sent only
#                            while that unit is active and its heartbeat
#                            ($SBX_SHARED_STATE/watch.beat) at most 5 s old (watch_beat).
#                            --check fails otherwise: without it no build moves anywhere
#
# The inventory's memory, sent on every run, so the control plane places workers by memory as well
# as by SBX_ACTIVE_LIMIT: `memory: {memTotalMib, memAvailableMib, memPressureFull10, memFloorMib,
# memPressureLimit, runningWorkers, vmCommittedMib, memfileMismatch}`.
#   - memTotalMib, memAvailableMib: /proc/meminfo; memFloorMib the effective floor. Without the two,
#     none of the three is sent (an error line): the control plane then places by SBX_ACTIVE_LIMIT
#     alone, as with an older agent.
#   - memPressureFull10: /proc/pressure/memory's `full avg10`. With no /proc/pressure (an older kernel,
#     or psi=0 at boot) it is left out, which is no brake, never "no starts"; the summary says
#     "psi":"absent", once per run.
#   - runningWorkers: every active sbx-worker@<id> unit (a worker pins its snapshot's memory file
#     whole at start, attached to the relay or not). It names a declared worker imported from
#     SH_SANDBOX_TEMPLATES, which has no template record, as well as a held build's (#1267).
#   - vmCommittedMib: per running worker, what its VMs hold that the kernel cannot reclaim, from its
#     slice's memory.stat (cgroup v2, sbx.slice/sbx-<id>.slice): anon + shmem + kernel (kernel_stack +
#     pagetables + slab on a kernel without the `kernel` line). Never memory.current: that counts the
#     page cache the VMs' files fill (rootfs, workspace), several GiB a worker that the kernel takes
#     back at need. The pinned memory file is file-backed and mlocked, so it is in neither: the
#     worker's cost counts it. A slice whose memory.stat cannot be read, or has no anon line, is left
#     out, never guessed; the summary lists it ("sliceUnread").
#   - memfileMismatch: the held builds whose memory file (snapshots/<snapshot>/memfile) is not exactly
#     the manifest's guest_ram_mb x 1 MiB (or is missing), and those whose snapshot directory has no
#     manifest.json at all (removed outside this agent, #1401: its error line and refusal say
#     "snapshot missing"; the build stays held so that its retire removes the record here): each is
#     an error line, the summary counts them ("memfileMismatch"), the control plane never places one
#     here, and this agent refuses to start one (reported `refused`) whatever a control plane asks.
#
# Nothing that names where an image lives leaves the host: a failed build's reason and its log are
# redacted (see redact()), the full log stays in $SBX_SRV/agent-logs (0700), and a template record or
# manifest that names SBX_REGISTRY is not sent (the build fails `leak_refused`). A failure's reason
# leads with a code a client can branch on: image_refused (#1224), bound_refused (#1320), pull_failed,
# probe_failed, disk_floor, spec_refused, build_failed or leak_refused; or agent_error, when the agent
# cannot carry on with a build it claimed (a gate record fetch that failed or does not match its
# digest, a report not accepted, no template record or manifest after the build). Every claimed
# build is reported failed, best effort, on any way out short of `built`.
#
# The start limit (§6.5), in activation(): a cold worker reads and pins its whole memory file before
# it attaches, and starts at once share the disk, so the agent starts at most SBX_START_CONCURRENCY
# less those starting now, per run, in the wanted answer's order (oldest lease first); the rest wait
# for the next run (15 s) and are counted in the summary (startQueued). activation() never waits for
# a start: `systemctl start` of the Type=simple worker unit returns at once.
#   - "Starting" comes from the control plane: the wanted answer's `starting` (openapi 1.13.0) lists the
#     builds placed here whose worker is not attached to the relay; a listed build whose unit is active
#     is starting. A control plane without `starting` cannot say what is attached, so the agent counts
#     its own: the workers it started less than SBX_START_WINDOW_S ago that are still active and wanted.
#     The limit thus holds with an older control plane too (it is the agent's). Either way a start
#     counts for SBX_START_WINDOW_S at most: a listed worker still not attached after it (one that
#     crash-loops, hangs, or cannot reach the relay) is stuck, said in an error line each run, and
#     holds no slot, so a few such workers cannot stop every other start on the host.
#   - $SBX_SRV/start-times (0600) keeps each start: worker, build id, epoch (and `seen` for a listed
#     worker this agent did not start, timed from when it was first seen; it gives no start time). A start is done when the
#     wanted answer still lists its build in `run` but no longer in `starting`; its time (to within the
#     15 s poll) goes into $SBX_SRV/start-seconds (0600, the last 10), and the inventory's limits report
#     their mean as startSeconds (absent until a start is done, so always with an older control plane),
#     beside startConcurrency.
#
# The idle grace (§6.5): with SBX_IDLE_GRACE_S > 0, the control plane keeps a released build in `run`
# for that long after its last lease ends (if the host has the slot and the memory), and lists it in
# the wanted answer's `graced`; a wanted build that needs the slot moves it to `stop`. The agent
# applies the answer as ever (a graced worker's unit runs, so nothing is started for it), never starts
# a graced build whose unit is not running (a grace keeps a worker, it never starts one), and counts
# the graced workers it runs in the summary ("graced":<n>).
#
# The token never reaches argv or a log: curl reads it from a 0600 header file, and no egress event is
# printed. Output: one JSON line per action, then one summary line {"agent":"summary","claimed","built",
# "failed","started","stopped","removed","errors","installed","preempted"} (installed: the agent installs, also counted in
# started; preempted: the workers stopped for preemption, also counted in stopped), in a --wanted-only run followed by "egress":"on"|"off" and
# "egressRead","egressAccepted","egressRefused","egressSkipped","egressRejected","egressNotOurs"; then,
# when there is something to say about memory, "psi":"absent", "sliceUnread":[<worker id>...] and
# "memfileMismatch":<n>; then "startQueued":<n> when the start limit left wanted workers for a later
# run; then "graced":<n> when the idle grace keeps any; then "sharedHeld":<n> when the shared root's
# gate held any shared worker; then "drained":<n> when the maintenance drain released any build. A
# refusal of its own settings is exit 2.
set -euo pipefail
# The variables the caller exported, before this script sets any default: for --check, which reads
# host-agent.env as the unit would, so the file's values beat the defaults below but not the caller's.
CALLER_ENV=" $(compgen -e | tr '\n' ' ') "
export LC_ALL=C

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# sbx-shared-root.sh beside this script, as install-host.sh --host-agent installs both; in a checkout,
# shared-root.sh beside it.
if [[ -z "${SBX_SHARED_ROOT_SCRIPT:-}" ]]; then
  SBX_SHARED_ROOT_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sbx-shared-root.sh"
  [[ -e "$SBX_SHARED_ROOT_SCRIPT" || ! -e "${SBX_SHARED_ROOT_SCRIPT%/*}/shared-root.sh" ]] ||
    SBX_SHARED_ROOT_SCRIPT="${SBX_SHARED_ROOT_SCRIPT%/*}/shared-root.sh"
fi
# sbx-migrate-workspaces.sh beside this script (install-host.sh --host-agent installs both); in a
# checkout, migrate-workspaces.sh beside it.
if [[ -z "${SBX_MIGRATE_SCRIPT:-}" ]]; then
  MIGRATE_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sbx-migrate-workspaces.sh"
  [[ -e "$MIGRATE_SCRIPT" || ! -e "${MIGRATE_SCRIPT%/*}/migrate-workspaces.sh" ]] ||
    MIGRATE_SCRIPT="${MIGRATE_SCRIPT%/*}/migrate-workspaces.sh"
else
  MIGRATE_SCRIPT="$SBX_MIGRATE_SCRIPT"
fi
: "${SBX_TEMPLATE_BUILD:=$REPO_ROOT/deploy/sbx/template-onboarding/template-build.sh}"
: "${SBX_INSTALL_HOST:=$REPO_ROOT/deploy/sbx/install-host.sh}"
HOST_ID_RE='^[a-z0-9][a-z0-9-]{0,30}$'
HANDLE_RE='^b-[0-9a-f]{26}$'
# A worker id: a shell-safe name, but never `probe`, whose slice (sbx.slice/sbx-probe.slice) is the copy
# probe's own (copy_builds; install-host.sh's valid_id refuses it too). Spelled out without `probe`, as
# ERE has no negative lookahead.
WORKER_RE='^(p(r(o(b(e[A-Za-z0-9_]+|[A-Za-df-z0-9_][A-Za-z0-9_]*)?|[A-Za-ac-z0-9_][A-Za-z0-9_]*)?|[A-Za-np-z0-9_][A-Za-z0-9_]*)?|[A-Za-qs-z0-9_][A-Za-z0-9_]*)?|[A-Za-oq-z_][A-Za-z0-9_]*)$'
TEMPLATE_ID_RE='^[a-z0-9][a-z0-9-]{0,30}$'
DIGEST_RE='^sha256:[0-9a-f]{64}$'
PLAIN_PATH_RE='^/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$' # install-host.sh's, for SBX_UNIT_DIR (it reads the same drop-in)

say() { printf '%s\n' "$*"; }
refuse() { echo "sbx-host-agent: $*" >&2; exit 2; }
CLAIMED=0 BUILT=0 FAILED=0 ERRORS=0 STARTED=0 STOPPED=0 REMOVED=0 INSTALLED=0 PREEMPTED=0
INSTALL_BACKOFF_S=300 # a failed agent install is retried no sooner (self-serve templates §4.1)
JWS_RE='^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$'
: "${SBX_SYS_ROOT:=/}" # a test seam: /proc, /sys
MEM_SUMMARY='' START_SUMMARY='' GRACE_SUMMARY='' SHARED_SUMMARY='' INFLIGHT=0
# The shared root (see the header): status's state and the inventory's sharedRoot, the gate's state at
# this activation, the workers it held, and the checks this run made (each its own scope's name).
SHARED_STATE='' SHARED_ROOT='' SHARED_GATE='' HELD='' SHARED_CHECKS=0
AGENT_MODE='' # main's: --once, --wanted-only or --check (check_settings stats SBX_SHARED in two of them)
# sbx-shared-root.sh's state directory (tmpfs): this agent keeps two files there, .agent-held (the state
# its held line last said) and .agent-no-scope (the no-systemd-run warning said, once per boot).
# SBX_SHARED_STATE is the script's own seam; SBX_SYSTEMD_RUN a test seam (a name not on PATH: none).
SHARED_STATE_DIR="${SBX_SHARED_STATE:-/run/sbx/shared}" SYSTEMD_RUN="${SBX_SYSTEMD_RUN:-systemd-run}"
SHARED_WATCH_UNIT=sbx-shared-watch.service # the stopped-worker watch (plan 4c D11): fence_watch
BUILD_ID_RE='^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$'
EGRESS=off EG_READ=0 EG_ACCEPTED=0 EG_REFUSED=0 EG_SKIPPED=0 EG_REJECTED=0 EG_NOT_OURS=0 EG_CODE=''
EGRESS_BATCH=1000 EGRESS_BATCHES=10 EGRESS_BUDGET_S=120
error() { ERRORS=$((ERRORS + 1)); say "{\"agent\":\"error\",\"why\":$(jq -Rn --arg w "$1" '$w')}"; }

# jctl ARGS...: journalctl ARGS, for a read piped to head. systemd starts a unit with SIGPIPE ignored
# unless it says IgnoreSIGPIPE=no (the agent's units do; a run outside them may still inherit it), and
# bash cannot un-ignore a signal ignored at its start: journalctl would then read on to the journal's
# end after head stopped reading, and the run would wait for it. So SIGPIPE is set back to its
# default for journalctl (env --default-signal=PIPE, GNU coreutils 8.31+, when this env has it;
# without it, only the bound below), and the read is bounded by SBX_AGENT_JOURNAL_TIMEOUT_S (timeout:
# exit 124, or 137 if TERM did not end it within 5 s; with no timeout on PATH, unbounded as before).
JCTL_PRE=() JCTL_PRE_SET=''
jctl() {
  if [[ -z "$JCTL_PRE_SET" ]]; then
    JCTL_PRE_SET=1
    ! command -v timeout >/dev/null || JCTL_PRE=(timeout -k 5 "${SBX_AGENT_JOURNAL_TIMEOUT_S:-60}")
    ! env --default-signal=PIPE true >/dev/null 2>&1 || JCTL_PRE+=(env --default-signal=PIPE)
  fi
  ${JCTL_PRE[@]+"${JCTL_PRE[@]}"} journalctl "$@"
}
# True for a journal read's exit status that says it was stopped: jctl's bound (124) or a signal
# other than SIGPIPE (141 is head having its batch).
jctl_stopped() { [[ "$1" =~ ^[0-9]+$ ]] && { [[ "$1" == 124 ]] || (($1 > 128 && $1 != 141)); }; }

check_settings() {
  local t v
  for t in jq curl df mktemp base64 sha256sum systemctl flock; do command -v "$t" >/dev/null || refuse "needs $t on PATH"; done
  SBX_SRV="${SBX_SRV-/srv/sbx}" SBX_ENV_DIR="${SBX_ENV_DIR-/etc/sbx}" SBX_UNIT_DIR="${SBX_UNIT_DIR-/etc/systemd/system}"
  [[ "$SBX_SRV" =~ ^(/[A-Za-z0-9_][A-Za-z0-9._-]*)+$ ]] || refuse "SBX_SRV='$SBX_SRV' must be an absolute path other than /"
  # A relative or padded unit dir would read as "credentials off" and build a snapshot without the CA.
  [[ "$SBX_UNIT_DIR" =~ $PLAIN_PATH_RE ]] || refuse "SBX_UNIT_DIR='$SBX_UNIT_DIR' must be a plain absolute path"
  # The shared root (host failover §3, §5; unset: the feature off), install-host.sh's check_shared rule
  # but for its device check: that one keeps an old worker binary off the shared root, and the
  # workers' installs make it; the agent writes only $SBX_SHARED/dist (publish, unpublish).
  #   - Always, by the string alone: a plain absolute path, not SBX_SRV (as written or resolved; SBX_SRV
  #     is local), inside it or around it.
  #   - Only in a --once run and --check, which touch the shared mount anyway (distribution): that it
  #     is a directory, and the same rule on its resolved path (a symlink into SBX_SRV). A
  #     --wanted-only run never stats it, so a dead mount (a stat stuck in D state) cannot hang the
  #     run that checks it and reports its state (sharedRoot): the check's own probe is bounded.
  if [[ -n "${SBX_SHARED:-}" ]]; then
    local shared srv srv_real=''
    [[ "$SBX_SHARED" =~ $PLAIN_PATH_RE ]] ||
      refuse "SBX_SHARED='$SBX_SHARED' must be an existing directory (the shared storage), named by an absolute path with no spaces and no trailing slash"
    srv_real="$(cd "$SBX_SRV" 2>/dev/null && pwd -P)" || srv_real="$SBX_SRV"
    for srv in "$SBX_SRV" "$srv_real"; do
      [[ "$SBX_SHARED" != "$srv" && "$SBX_SHARED" != "$srv"/* && "$srv" != "$SBX_SHARED"/* ]] ||
        refuse "SBX_SHARED='$SBX_SHARED' must not be SBX_SRV ($srv), inside it or contain it: SBX_SRV is this host's own storage"
    done
    if [[ "$AGENT_MODE" != --wanted-only ]]; then
      [[ -d "$SBX_SHARED" ]] ||
        refuse "SBX_SHARED='$SBX_SHARED' must be an existing directory (the shared storage), named by an absolute path with no spaces and no trailing slash"
      shared="$(cd "$SBX_SHARED" && pwd -P)" && srv="$(cd "$SBX_SRV" && pwd -P)" ||
        refuse "cannot resolve SBX_SHARED='$SBX_SHARED' or SBX_SRV='$SBX_SRV'"
      [[ "$shared" != "$srv" && "$shared" != "$srv"/* && "$srv" != "$shared"/* ]] ||
        refuse "SBX_SHARED='$SBX_SHARED' ($shared) must not be SBX_SRV ($srv), inside it or contain it: SBX_SRV is this host's own storage"
    fi
  fi
  # sbx-shared-root.sh's settings (it reads host-agent.env too), with its ranges but 0 for its probe,
  # cut and mount bounds (see the header). Empty is the default.
  local b lo hi
  for b in SBX_SHARED_STALE_S:45:600 SBX_SHARED_PROBE_S:1:30 SBX_SHARED_CUT_S:1:30 SBX_SHARED_MOUNT_S:1:120 SBX_SHARED_RETRY_S:0:3600 SBX_SHARED_PROBE_FAIL_S:0:600 SBX_SHARED_STOPPED_S:2:30; do
    v="${b%%:*}" lo="${b#*:}" hi="${b##*:}"
    lo="${lo%:*}"
    [[ -z "${!v:-}" ]] || { [[ "${!v}" =~ ^(0|[1-9][0-9]{0,3})$ ]] && ((${!v} >= lo && ${!v} <= hi)); } ||
      refuse "$v must be whole seconds, $lo to $hi, without a leading zero (sbx-shared-root.sh's bound)$([[ "${!v}" != 0 || ! "$v" =~ _(PROBE|CUT|MOUNT)_S$ ]] || echo ": 0 is shared-root.sh's test seam, and would abandon every step at once")"
  done
  # The operator's fstab for the remount (plan 4b D10): its mode, owner, entry count, type and mount
  # point, as sbx-shared-root.sh checks them; only the mount point and type fields are read.
  if [[ -n "${SBX_SHARED_FSTAB:-}" ]]; then
    local fs="$SBX_SHARED_FSTAB" n mp ft
    [[ -n "${SBX_SHARED:-}" ]] || refuse 'SBX_SHARED_FSTAB is set without SBX_SHARED: it remounts the shared root, which SBX_SHARED names'
    [[ "$fs" =~ $PLAIN_PATH_RE && -f "$fs" ]] || refuse "SBX_SHARED_FSTAB='$fs' must name a file by a plain absolute path"
    [[ "$(stat -c '%a %u' "$fs" 2>/dev/null || stat -f '%Lp %u' "$fs")" == "600 $(id -u)" ]] ||
      refuse "SBX_SHARED_FSTAB ($fs) must be mode 0600 and owned by the running user: it holds the shared root's key"
    read -r n mp ft < <(awk '!/^[[:space:]]*(#|$)/ { n++; mp = $2; t = $3 } END { print n + 0, mp, t }' "$fs")
    [[ "$n" == 1 ]] || refuse "SBX_SHARED_FSTAB ($fs) must hold exactly one entry (it holds $n)"
    [[ "$ft" == ceph ]] || refuse "SBX_SHARED_FSTAB ($fs): the entry's type must be ceph (a recovery mounts it with noshare)"
    [[ "$mp" =~ $PLAIN_PATH_RE && ("$SBX_SHARED" == "$mp" || "$SBX_SHARED" == "$mp"/*) ]] ||
      refuse "SBX_SHARED_FSTAB ($fs): the entry's mount point ($mp) must hold SBX_SHARED ($SBX_SHARED)"
  fi
  [[ "${SBX_API_URL:-}" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || refuse 'SBX_API_URL must be https://<api host>'
  [[ "${SBX_HOST_ID:-}" =~ $HOST_ID_RE ]] || refuse "SBX_HOST_ID must match $HOST_ID_RE"
  : "${SBX_HOST_TOKEN_FILE:=$SBX_ENV_DIR/host-agent.token}"
  [[ -f "$SBX_HOST_TOKEN_FILE" && -r "$SBX_HOST_TOKEN_FILE" ]] || refuse 'SBX_HOST_TOKEN_FILE must name a readable file'
  local mode
  mode="$(stat -c '%a %u' "$SBX_HOST_TOKEN_FILE" 2>/dev/null || stat -f '%Lp %u' "$SBX_HOST_TOKEN_FILE")"
  [[ "$mode" == "600 $(id -u)" ]] || refuse "$SBX_HOST_TOKEN_FILE must be mode 0600 and owned by the running user"
  [[ "$(<"$SBX_HOST_TOKEN_FILE")" =~ ^[0-9a-f]{64}$ ]] || refuse "$SBX_HOST_TOKEN_FILE must hold 64 hex characters"
  [[ -n "${SBX_KERNEL:-}" && -f "$SBX_KERNEL" ]] || refuse 'SBX_KERNEL must name the guest kernel file'
  [[ -x "$SBX_TEMPLATE_BUILD" ]] || refuse "no template-build.sh at $SBX_TEMPLATE_BUILD"
  : "${SBX_START_CONCURRENCY:=4}" "${SBX_START_WINDOW_S:=300}"
  [[ "$SBX_START_CONCURRENCY" =~ ^[1-9][0-9]{0,8}$ ]] ||
    refuse 'SBX_START_CONCURRENCY must be a whole number, at least 1, without a leading zero (0 would start no worker)'
  [[ "$SBX_START_WINDOW_S" =~ ^[1-9][0-9]{0,8}$ ]] ||
    refuse 'SBX_START_WINDOW_S must be a whole number of seconds, at least 1, without a leading zero'
  : "${SBX_IDLE_GRACE_S:=0}"
  if ! [[ "$SBX_IDLE_GRACE_S" =~ ^(0|[1-9][0-9]{0,4})$ ]] || ((SBX_IDLE_GRACE_S > 86400)); then
    refuse 'SBX_IDLE_GRACE_S must be a whole number of seconds, 0 (off) to 86400, without a leading zero'
  fi
  for v in SBX_DISK_FLOOR_GB SBX_BUILD_CONCURRENCY SBX_ACTIVE_LIMIT SBX_IDLE_LIMIT_S; do
    [[ -z "${!v:-}" || "${!v}" =~ ^(0|[1-9][0-9]{0,8})$ ]] || refuse "$v must be a whole number without a leading zero"
  done
  : "${SBX_DISK_FLOOR_GB:=60}" "${SBX_BUILD_CONCURRENCY:=1}" "${SBX_ACTIVE_LIMIT:=0}" "${SBX_IDLE_LIMIT_S:=0}"
  ((SBX_BUILD_CONCURRENCY >= 1 && SBX_BUILD_CONCURRENCY <= 4)) || refuse 'SBX_BUILD_CONCURRENCY must be 1-4'
  [[ -z "${SBX_MEM_FLOOR_MIB:-}" || "$SBX_MEM_FLOOR_MIB" =~ ^[1-9][0-9]{0,8}$ ]] ||
    refuse 'SBX_MEM_FLOOR_MIB must be a whole number of MiB, at least 1, without a leading zero'
  : "${SBX_MEM_PRESSURE_LIMIT:=10}"
  if ! [[ "$SBX_MEM_PRESSURE_LIMIT" =~ ^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$ ]] ||
    ! awk -v v="$SBX_MEM_PRESSURE_LIMIT" 'BEGIN { exit !(v > 0 && v <= 100) }'; then
    refuse 'SBX_MEM_PRESSURE_LIMIT must be a number more than 0 and at most 100 (PSI full avg10, a percentage)'
  fi
  [[ "$SBX_SYS_ROOT" == /* ]] || refuse 'SBX_SYS_ROOT must be an absolute path'
  # build-snapshot.sh's values (#1320): a typo fails here, at the start, rather than each build (exit 2).
  case "${BUILD_VM_MEMORY_BOUND:-}" in
  '' | auto | required | off) ;;
  *) refuse 'BUILD_VM_MEMORY_BOUND must be empty, auto, required or off (build-snapshot.sh'"'"'s bound on the build VMs'"'"' memory)' ;;
  esac
  # Template auto-install (self-serve templates §8.1): on, the agent installs workers itself from the
  # host bundle setup.sh writes. A host given the new host-agent.env without the bundle refuses here,
  # before any call, rather than half-installing.
  : "${SBX_AGENT_INSTALL:=0}" "${SBX_AGENT_BUNDLE:=$SBX_ENV_DIR/host-agent}"
  [[ "$SBX_AGENT_INSTALL" == 0 || "$SBX_AGENT_INSTALL" == 1 ]] ||
    refuse 'SBX_AGENT_INSTALL must be 0 (install no worker) or 1 (install the run workers this host lacks)'
  if [[ "$SBX_AGENT_INSTALL" == 1 ]]; then
    [[ -f "$SBX_AGENT_BUNDLE/worker-defaults.env" && -r "$SBX_AGENT_BUNDLE/worker-defaults.env" ]] ||
      refuse "SBX_AGENT_INSTALL=1 needs the host bundle: no readable $SBX_AGENT_BUNDLE/worker-defaults.env (copy setup.sh's host bundle to SBX_AGENT_BUNDLE)"
  fi
  # The host's own bounds on what the agent installs (the control plane places; the host decides what
  # it runs): the templates, egress, and the guest size.
  local t ids=()
  if [[ -n "${SBX_AGENT_INSTALL_ONLY+set}" && "$SBX_AGENT_INSTALL_ONLY" != '*' ]]; then
    # Split by read, never by an unquoted expansion: a `*` among the ids would glob (the agent's cwd
    # is / under systemd) into names that look like template ids.
    read -r -a ids <<<"${SBX_AGENT_INSTALL_ONLY//,/ }"
    for t in ${ids[@]+"${ids[@]}"}; do
      [[ "$t" =~ $TEMPLATE_ID_RE ]] || refuse "SBX_AGENT_INSTALL_ONLY: '$t' is not a template id (or '*' alone for any)"
    done
  fi
  : "${SBX_AGENT_EGRESS:=1}"
  [[ "$SBX_AGENT_EGRESS" == 0 || "$SBX_AGENT_EGRESS" == 1 ]] ||
    refuse 'SBX_AGENT_EGRESS must be 0 (install no egress template) or 1 (install them)'
  # Whether the inventory carries the own-registry hash (#1215); empty is the default, as above.
  : "${SBX_AGENT_REPORT_REGISTRY:=1}"
  [[ "$SBX_AGENT_REPORT_REGISTRY" == 0 || "$SBX_AGENT_REPORT_REGISTRY" == 1 ]] ||
    refuse 'SBX_AGENT_REPORT_REGISTRY must be 0 (leave registrySha256 out of the inventory) or 1 (report it)'
  # Whether this host takes part in preemption (#1211); empty is the default, as above.
  : "${SBX_AGENT_PREEMPT:=1}"
  [[ "$SBX_AGENT_PREEMPT" == 0 || "$SBX_AGENT_PREEMPT" == 1 ]] ||
    refuse 'SBX_AGENT_PREEMPT must be 0 (opt this host out of preemption) or 1 (take part, the default)'
  # Whether the agent renews the worker tokens it issued (#1212); empty is the default, as above.
  : "${SBX_AGENT_RENEW:=1}"
  [[ "$SBX_AGENT_RENEW" == 0 || "$SBX_AGENT_RENEW" == 1 ]] ||
    refuse 'SBX_AGENT_RENEW must be 0 (renew no worker token: each agent-installed worker is refused at its first attach after its token expires) or 1 (renew them, the default)'
  [[ -z "${SBX_AGENT_MAX_GUEST_MB:-}" || ("$SBX_AGENT_MAX_GUEST_MB" =~ ^[1-9][0-9]{2,6}$ && "$SBX_AGENT_MAX_GUEST_MB" -ge 128) ]] ||
    refuse 'SBX_AGENT_MAX_GUEST_MB must be a whole number of MiB, at least 128, without a leading zero'
  # The long-poll wanted read (#1281); empty is the default (off), as above.
  : "${SBX_AGENT_WANTED_WAIT_S:=0}" "${SBX_AGENT_WANTED_LOOP_S:=210}"
  [[ "$SBX_AGENT_WANTED_WAIT_S" =~ ^(0|[1-9]|1[0-9]|2[0-5])$ ]] ||
    refuse 'SBX_AGENT_WANTED_WAIT_S must be a whole number of seconds from 0 (off, the default) to 25'
  [[ "$SBX_AGENT_WANTED_LOOP_S" =~ ^[1-9][0-9]{1,2}$ ]] && ((SBX_AGENT_WANTED_LOOP_S >= 30 && SBX_AGENT_WANTED_LOOP_S <= 240)) ||
    refuse 'SBX_AGENT_WANTED_LOOP_S must be a whole number of seconds from 30 to 240'
  # The bound on one journal read (jctl); empty is the default, as above.
  : "${SBX_AGENT_JOURNAL_TIMEOUT_S:=60}"
  [[ "$SBX_AGENT_JOURNAL_TIMEOUT_S" =~ ^[1-9][0-9]{0,3}$ ]] && ((SBX_AGENT_JOURNAL_TIMEOUT_S <= 3600)) ||
    refuse 'SBX_AGENT_JOURNAL_TIMEOUT_S must be a whole number of seconds from 1 to 3600'
  # The migration's time budget per --once run (mig_budget); empty is the default.
  : "${SBX_AGENT_MIGRATE_BUDGET_S:=1800}"
  [[ "$SBX_AGENT_MIGRATE_BUDGET_S" =~ ^[1-9][0-9]{1,3}$ ]] && ((SBX_AGENT_MIGRATE_BUDGET_S >= 60 && SBX_AGENT_MIGRATE_BUDGET_S <= 7200)) ||
    refuse 'SBX_AGENT_MIGRATE_BUDGET_S must be a whole number of seconds from 60 to 7200'
  # The Ceph session settings the inventory's fence reports (fence_report); unset is left out.
  for v in SBX_CEPH_SESSION_TIMEOUT_S SBX_CEPH_SESSION_AUTOCLOSE_S; do
    [[ -z "${!v:-}" || "${!v}" =~ ^[1-9][0-9]{0,8}$ ]] ||
      refuse "$v must be a whole number of seconds, at least 1, without a leading zero (the CephFS MDS setting, as read on the cluster)"
  done
  [[ -z "${SBX_CEPH_BLOCKLIST_ON_TIMEOUT:-}" || "$SBX_CEPH_BLOCKLIST_ON_TIMEOUT" == 0 || "$SBX_CEPH_BLOCKLIST_ON_TIMEOUT" == 1 ]] ||
    refuse 'SBX_CEPH_BLOCKLIST_ON_TIMEOUT must be 1 (the cluster blocklists a client whose session times out) or 0 (it does not)'
}

# agent_guard RECORD: why this host's bounds (SBX_AGENT_INSTALL_ONLY, SBX_AGENT_EGRESS,
# SBX_AGENT_MAX_GUEST_MB) refuse an agent install of RECORD's worker; nothing when they allow it.
agent_guard() {
  local id egress guest t ok=0 ids=()
  id="$(jq -r '.id | strings' "$1" 2>/dev/null)" || id=''
  if [[ -n "${SBX_AGENT_INSTALL_ONLY+set}" && "$SBX_AGENT_INSTALL_ONLY" != '*' ]]; then
    read -r -a ids <<<"${SBX_AGENT_INSTALL_ONLY//,/ }"
    for t in ${ids[@]+"${ids[@]}"}; do [[ -z "$id" || "$t" != "$id" ]] || ok=1; done
    ((ok)) || { printf 'template %s is not in SBX_AGENT_INSTALL_ONLY on this host' "${id:-?}"; return 0; }
  fi
  egress="$(jq -r '.egress' "$1" 2>/dev/null)" || egress=''
  if [[ "$SBX_AGENT_EGRESS" != 1 && "$egress" != false ]]; then
    printf 'template %s asks for egress and this host installs none (SBX_AGENT_EGRESS=0)' "${id:-?}"
    return 0
  fi
  if [[ -n "${SBX_AGENT_MAX_GUEST_MB:-}" ]]; then
    guest="$(jq -r '.guest_ram_mb | numbers' "$1" 2>/dev/null)" || guest=''
    if ! [[ "$guest" =~ ^[1-9][0-9]{0,6}$ ]] || ((guest > SBX_AGENT_MAX_GUEST_MB)); then
      printf 'template %s guest_ram_mb %s is over SBX_AGENT_MAX_GUEST_MB %s on this host' "${id:-?}" "${guest:-unknown}" "$SBX_AGENT_MAX_GUEST_MB"
    fi
  fi
}

HDR=''
api() { # api METHOD PATH [BODY_FILE] -> the body on stdout; fails on any non-2xx
  local ca=() data=()
  [[ -z "${SBX_API_CA_FILE:-}" ]] || ca=(--cacert "$SBX_API_CA_FILE")
  [[ -z "${3:-}" ]] || data=(-H 'Content-Type: application/json' --data-binary "@$3")
  # ${a[@]+"${a[@]}"}: an empty array under set -u is an error in bash 3.2 (macOS's /bin/bash).
  curl -fsS --max-time 60 --proto =https ${ca[@]+"${ca[@]}"} -H "@$HDR" -X "$1" ${data[@]+"${data[@]}"} "$SBX_API_URL$2"
}

# api_status METHOD PATH BODY_FILE OUT_FILE: api()'s call without -f, so a refusal's status and body are
# kept (a 403 worker_tokens_off told from another 403). Prints the HTTP status (000: no answer); the
# answer's body goes to OUT_FILE (empty with no answer). BODY_FILE '' sends none. Never fails.
api_status() {
  local ca=() data=() code
  [[ -z "${SBX_API_CA_FILE:-}" ]] || ca=(--cacert "$SBX_API_CA_FILE")
  [[ -z "${3:-}" ]] || data=(-H 'Content-Type: application/json' --data-binary "@$3")
  : >"$4"
  code="$(curl -sS --max-time 60 --proto =https ${ca[@]+"${ca[@]}"} -H "@$HDR" -X "$1" ${data[@]+"${data[@]}"} \
    -o "$4" -w '%{http_code}' "$SBX_API_URL$2" 2>/dev/null)" || true
  [[ "$code" =~ ^[0-9]{3}$ && "$code" != 000 ]] || { code=000; : >"$4"; }
  printf '%s' "$code"
}

# registry_logged_in: REGISTRY_AUTH_FILE holds an entry for SBX_REGISTRY (podman's auth.json shape).
registry_logged_in() {
  local f="${REGISTRY_AUTH_FILE:-/run/containers/0/auth.json}"
  [[ -r "$f" ]] && jq -e --arg h "$SBX_REGISTRY" '.auths // {} | has($h)' "$f" >/dev/null 2>&1
}

free_gb() { df -Pk "$SBX_SRV" 2>/dev/null | awk 'NR==2 { printf "%d", $4 / 1048576 }'; }

# A file's size in bytes (GNU stat, then BSD's); empty when it is not there.
file_size() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || true; }
file_mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || true; }

# The records of the snapshots this host holds, as template-build.sh writes them.
held_records() {
  local f
  for f in "$SBX_SRV"/templates/*.json; do
    [[ -f "$f" ]] || continue
    jq -e '.schema == "moca-sbx-template/1" and (.manifest_hash | test("^sha256:[0-9a-f]{64}$"))' "$f" >/dev/null 2>&1 || continue
    printf '%s\n' "$f"
  done
}

# copying_list: the copies in progress ($SBX_SRV/copying/<hex>, copy_builds' markers) as a JSON array
# of build ids.
copying_list() {
  local f sep=''
  printf '['
  for f in "$SBX_SRV"/copying/*; do
    [[ -f "$f" && "${f##*/}" =~ ^[0-9a-f]{64}$ ]] || continue
    printf '%s"sha256:%s"' "$sep" "${f##*/}"
    sep=','
  done
  printf ']'
}

# Every active sbx-worker@<id> unit on this host, one worker id a line. A worker imported from
# SH_SANDBOX_TEMPLATES has no template record, so held_records() never names it, but its active unit
# is still this host's claim that it runs — as a held build's is — and its sandboxes' egress events
# are this host's to ship (#1267).
active_worker_units() {
  local u
  systemctl list-units --type=service --state=active --no-legend --plain --no-pager 'sbx-worker@*.service' 2>/dev/null |
    while IFS=' ' read -r u _; do
      u="${u#sbx-worker@}"
      u="${u%.service}"
      [[ "$u" =~ $WORKER_RE ]] && printf '%s\n' "$u"
    done || true
}

# The inventory's memory object (see the header) into $WORK/memory.json, without the figures (and an
# error line) when /proc/meminfo gives no MemTotal or MemAvailable. Notes for the summary go into
# MEM_SUMMARY, and the builds whose memory file does not match into $WORK/memfile-mismatch (one
# manifest hash a line), which activation() refuses to start. A build whose snapshot directory is gone
# is one of them, and is also in $WORK/snapshot-missing, so its error and refusal say so.
memory_report() {
  local root="${SBX_SYS_ROOT%/}" total avail psi='' floor rec hash snap w guest size cur mm=0
  local running="$WORK/mem.running" committed="$WORK/mem.committed" unread="$WORK/mem.unread"
  : >"$running"; : >"$committed"; : >"$unread"; : >"$WORK/memfile-mismatch"; : >"$WORK/snapshot-missing"
  MEM_SUMMARY=''
  total="$(awk '$1 == "MemTotal:" { printf "%d", $2 / 1024 }' "$root/proc/meminfo" 2>/dev/null || true)"
  avail="$(awk '$1 == "MemAvailable:" { printf "%d", $2 / 1024 }' "$root/proc/meminfo" 2>/dev/null || true)"
  # PSI's `full avg10`: absent with no /proc/pressure (no brake), said once in the summary.
  if [[ -r "$root/proc/pressure/memory" ]]; then
    psi="$(awk '$1 == "full" { for (i = 2; i <= NF; i++) if ($i ~ /^avg10=/) { sub(/^avg10=/, "", $i); print $i } }' "$root/proc/pressure/memory" 2>/dev/null || true)"
  fi
  [[ "$psi" =~ ^[0-9]{1,3}(\.[0-9]+)?$ ]] || { psi=''; MEM_SUMMARY+=',"psi":"absent"'; }
  while IFS= read -r rec; do
    hash="$(jq -r .manifest_hash "$rec")" snap="$(jq -r '.snapshot // empty' "$rec")" w="$(jq -r '.worker // empty' "$rec")"
    # The memory file a worker pins is the guest's whole RAM (a Full snapshot): its size must be
    # guest_ram_mb x 1 MiB exactly, or the build's cost is not what the control plane counts.
    guest='' size=''
    if [[ "$snap" =~ ^[A-Za-z0-9._-]+$ && "$snap" != . && "$snap" != .. ]]; then
      guest="$(jq -r '.guest_ram_mb // empty' "$SBX_SRV/snapshots/$snap/manifest.json" 2>/dev/null || true)"
      size="$(file_size "$SBX_SRV/snapshots/$snap/memfile")"
    fi
    if [[ "$snap" =~ ^[A-Za-z0-9._-]+$ && "$snap" != . && "$snap" != .. && ! -f "$SBX_SRV/snapshots/$snap/manifest.json" ]]; then
      # The snapshot directory is gone (removed by hand, or a removal cut between the snapshot's
      # delete and the record's), its record left (#1401). Still held and still a mismatch, so a
      # retire's removal reaches this host and deletes the record; but said for what it is.
      mm=$((mm + 1))
      printf '%s\n' "$hash" >>"$WORK/memfile-mismatch"
      printf '%s\n' "$hash" >>"$WORK/snapshot-missing"
      error "snapshot missing: build $hash (snapshot $snap): $SBX_SRV/snapshots/$snap has no manifest.json, but its record $rec is still here; it is not placed or started on this host. Retire the build (that removes the record) and rebuild it"
    elif ! [[ "$guest" =~ ^[1-9][0-9]*$ && "$size" =~ ^[0-9]+$ ]] || ((size != guest * 1048576)); then
      mm=$((mm + 1))
      printf '%s\n' "$hash" >>"$WORK/memfile-mismatch"
      error "memfile mismatch: build $hash (snapshot ${snap:-?}): its memory file is ${size:-missing}${size:+ bytes}, not guest_ram_mb ${guest:-?} x 1 MiB; it is not placed or started on this host"
    fi
    [[ "$w" =~ $WORKER_RE ]] || continue
    grep -qxF -- "$w" "$running" && continue
    systemctl is-active --quiet "sbx-worker@$w.service" || continue
    printf '%s\n' "$w" >>"$running"
  done < <(held_records)
  # A declared worker has no held record; every active unit is still a worker this host runs.
  while IFS= read -r w; do
    grep -qxF -- "$w" "$running" && continue
    printf '%s\n' "$w" >>"$running"
  done < <(active_worker_units)
  # Each running worker's VMs' unreclaimable memory: anon + shmem + kernel, bytes to MiB; no anon
  # line: unread.
  while IFS= read -r w; do
    cur="$(awk '$2 ~ /^[0-9]+$/ { v[$1] = $2 }
      END { if (!("anon" in v)) exit
            k = ("kernel" in v) ? v["kernel"] : v["kernel_stack"] + v["pagetables"] + v["slab"]
            printf "%d", (v["anon"] + v["shmem"] + k) / 1048576 }' \
      "$root/sys/fs/cgroup/sbx.slice/sbx-$w.slice/memory.stat" 2>/dev/null || true)"
    if [[ "$cur" =~ ^[0-9]+$ ]]; then
      printf '%s\t%s\n' "$w" "$cur" >>"$committed"
    else
      printf '%s\n' "$w" >>"$unread"
      say "{\"agent\":\"note\",\"worker\":\"$w\",\"why\":\"its slice's memory.stat is unreadable: its VMs' memory is not reported\"}"
    fi
  done <"$running"
  [[ ! -s "$unread" ]] || MEM_SUMMARY+=",\"sliceUnread\":$(jq -Rsc 'split("\n") | map(select(length > 0))' "$unread")"
  ((mm == 0)) || MEM_SUMMARY+=",\"memfileMismatch\":$mm"
  # Without MemTotal and MemAvailable, the object carries no memory figures (the control plane then
  # places by SBX_ACTIVE_LIMIT alone), but still the workers and the mismatches.
  if [[ "$total" =~ ^[0-9]+$ && "$avail" =~ ^[0-9]+$ ]] && ((total > 0)); then
    if [[ -n "${SBX_MEM_FLOOR_MIB:-}" ]]; then
      floor="$SBX_MEM_FLOOR_MIB"
    else
      floor=$((total / 10))
      ((floor >= 4096)) || floor=4096
    fi
  else
    total='' avail='' floor=''
    error 'no MemTotal or MemAvailable in /proc/meminfo: no memory figures reported, so placement here is by SBX_ACTIVE_LIMIT alone'
  fi
  jq -n --arg total "$total" --arg avail "$avail" --arg psi "$psi" --arg floor "$floor" \
    --argjson limit "$SBX_MEM_PRESSURE_LIMIT" --rawfile r "$running" --rawfile c "$committed" --rawfile m "$WORK/memfile-mismatch" \
    '(if $total == "" then {} else
        {memTotalMib: ($total | tonumber), memAvailableMib: ($avail | tonumber), memFloorMib: ($floor | tonumber)} end)
     + (if $psi == "" then {} else {memPressureFull10: ($psi | tonumber)} end)
     + {memPressureLimit: $limit,
        runningWorkers: ($r | split("\n") | map(select(length > 0))),
        vmCommittedMib: ($c | split("\n") | map(select(length > 0) | split("\t") | {key: .[0], value: (.[1] | tonumber)}) | from_entries),
        memfileMismatch: ($m | split("\n") | map(select(length > 0)) | unique)}' >"$WORK/memory.json"
}

# fence_report: the inventory's `fence` (host failover §6.4) into FENCE, as a JSON object: the terms
# a takeover of this host's workspaces is bounded by. sessionTimeoutS, sessionAutocloseS and
# blocklistOnTimeout are SBX_CEPH_SESSION_TIMEOUT_S, SBX_CEPH_SESSION_AUTOCLOSE_S and
# SBX_CEPH_BLOCKLIST_ON_TIMEOUT (1 true, 0 false), each left out when unset. selfFenceS, fsyncS,
# detectS, flushS and freezeS (the freeze watch's bound, which the control plane adds to the Ceph
# side: plan 4b D7) are the worker's, as microvm-worker -fence-times (SBX_WORKER_BIN) prints them:
# each the largest over a run with the worker defaults ($SBX_AGENT_BUNDLE/worker-defaults.env: a
# worker yet to be installed) and one run per installed worker, with its $SBX_ENV_DIR/workers/<id>.env
# over the unit's Environment= lines, as sbx-worker@.service layers them (install-host.sh writes the
# defaults into that file). Each run gets only the unit's lines and the file's term lines
# (fence_env), never the rest of the file. A longer term is the safe reading, so a worker an operator
# gave a longer one raises the report, and none lowers it: detectS is 15 only when every run requires
# the relay's liveness frames. The agent's own environment never sets the terms a worker reads (the
# agent's host-agent.env is not a worker's). Any run that cannot say (no binary, an older build without the
# flag, a setting it refuses, an unreadable env file, output that is not one JSON object of the five
# whole numbers, such as an older worker's four without freezeS) leaves all five out, with an error
# line naming its env file: no worker terms is no failover of this host. stopWatchS is the
# stopped-worker watch's bound (plan 4c D11), from the watch's own heartbeat, sent only while
# sbx-shared-watch.service is active and its heartbeat fresh (watch_beat): a watch that is not
# running is left out with no error line (the control plane then reads the fence incomplete, failover
# off); one that runs with a stale, missing or unparsable heartbeat, with an error line.
fence_report() {
  local bin="${SBX_WORKER_BIN:-/usr/local/libexec/sbx/microvm-worker}" terms='{}' runs='' failed='' f
  local -a envs
  if [[ ! -x "$bin" ]]; then
    error "fence terms: no worker binary at $bin (SBX_WORKER_BIN): the inventory's fence leaves the worker's out"
  else
    # The defaults file is optional (SBX_AGENT_INSTALL=0 needs none): without it, the built-in
    # defaults.
    envs=("${WORKER_UNIT_ENV[@]}")
    f="$SBX_AGENT_BUNDLE/worker-defaults.env"
    [[ ! -r "$f" ]] || fence_env "$f"
    fence_run "$f" "${envs[@]}" || failed=1
    for f in "$SBX_ENV_DIR"/workers/*.env; do
      [[ -e "$f" ]] || continue
      if [[ ! -f "$f" || ! -r "$f" ]]; then
        error "fence terms: cannot read $f: the inventory's fence leaves the worker's out"
        failed=1
        continue
      fi
      envs=("${WORKER_UNIT_ENV[@]}")
      fence_env "$f"
      fence_run "$f" "${envs[@]}" || failed=1
    done
    [[ -n "$failed" ]] ||
      terms="$(jq -cs '{selfFenceS: (map(.selfFenceS) | max), fsyncS: (map(.fsyncS) | max),
        detectS: (map(.detectS) | max), flushS: (map(.flushS) | max), freezeS: (map(.freezeS) | max)}' <<<"$runs")"
  fi
  FENCE="$(jq -cn --arg t "${SBX_CEPH_SESSION_TIMEOUT_S:-}" --arg a "${SBX_CEPH_SESSION_AUTOCLOSE_S:-}" \
    --arg b "${SBX_CEPH_BLOCKLIST_ON_TIMEOUT:-}" --argjson w "$terms" '
    (if $t == "" then {} else {sessionTimeoutS: ($t | tonumber)} end)
    + (if $a == "" then {} else {sessionAutocloseS: ($a | tonumber)} end)
    + (if $b == "" then {} else {blocklistOnTimeout: ($b == "1")} end)
    + $w')"
  fence_watch
}

# watch_beat: the stopped-worker watch's heartbeat (sbx-shared-root.sh writes
# $SBX_SHARED_STATE/watch.beat, {"at":<epoch s>,"stopWatchS":<its bound>}, at the end of every pass)
# is at most WATCH_BEAT_FRESH_S old by this host's clock and names its bound in whole seconds (into
# BEAT_SW): the bound the running watch enforces, not one this agent's environment would give. False,
# with BEAT_WHY, when it is missing, does not parse, is older, or is from the future (the clock moved
# back: no proof either).
# The bound with a pass of P seconds (a 1 s tick plus its reads) is about SBX_SHARED_STOPPED_S + 2P:
# a stop is first seen up to a pass late, and acted on at the first pass a full SBX_SHARED_STOPPED_S
# later. A beat at most WATCH_BEAT_FRESH_S old admits P up to that, so the watch reports
# SBX_SHARED_STOPPED_S + 2 x WATCH_BEAT_FRESH_S (shared-root.sh BOUND_S, the same 5): 20 s at the
# default, 40 at 30, under T_flush (60 s), so the control plane's max(flushS, stopWatchS) changes no
# takeover time. A live watch is nowhere near 5 s a pass; a slower one is failover off.
WATCH_BEAT_FRESH_S=5
watch_beat() {
  local f="${SBX_SHARED_STATE:-/run/sbx/shared}/watch.beat" at sw age
  BEAT_WHY='' BEAT_SW=''
  if [[ ! -f "$f" ]]; then BEAT_WHY="no heartbeat at $f"; return 1; fi
  read -r at sw < <(jq -r '"\(.at | numbers) \(.stopWatchS | numbers)"' "$f" 2>/dev/null || true) || true
  if [[ ! "${at:-}" =~ ^[0-9]{1,12}$ || ! "${sw:-}" =~ ^[1-9][0-9]{0,3}$ ]]; then
    BEAT_WHY="its heartbeat $f does not parse (it needs at and stopWatchS in whole seconds)"
    return 1
  fi
  age=$(($(date +%s) - at))
  if ((age < 0 || age > WATCH_BEAT_FRESH_S)); then
    BEAT_WHY="its heartbeat $f is ${age} s old, not 0 to ${WATCH_BEAT_FRESH_S} s (the watch is wedged, or the clock moved)"
    return 1
  fi
  BEAT_SW="$sw"
}
# fence_watch: stopWatchS into FENCE, from the watch's own heartbeat (see fence_report).
fence_watch() {
  systemctl is-active --quiet "$SHARED_WATCH_UNIT" 2>/dev/null || return 0
  if ! watch_beat; then
    error "fence terms: $SHARED_WATCH_UNIT is active but $BEAT_WHY: the inventory's fence leaves stopWatchS out"
    return 0
  fi
  FENCE="$(jq -c --argjson s "$BEAT_SW" '. + {stopWatchS: $s}' <<<"$FENCE")"
}

# fence_env FILE: FILE's lines that set a fence term, appended to fence_report's envs: the two
# durations and SH_RELAY_LIVENESS, which decides the worker's detectS (15 with 1, else 40). Only these:
# the run's environment is env's argv, which any user can read in the process list, and a worker's
# env file can hold its SANDBOX_TOKEN (an install without --token-file). A later line wins, as in
# systemd's EnvironmentFile=.
fence_env() {
  local line
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ ! "$line" =~ ^(SH_WORKER_SELF_FENCE_SECONDS|SH_EXEC_FSYNC_SECONDS|SH_RELAY_LIVENESS)= ]] || envs+=("$line")
  done <"$1"
}

# fence_run ENV_FILE VAR=VALUE...: fence_report's one run of $bin -fence-times with that environment
# (ENV_FILE names it in an error line), its five terms appended to fence_report's runs as one line;
# false, with an error line, when it exits other than 0 or prints anything but exactly one JSON
# object of the five whole numbers of seconds (an older worker's four, without freezeS, is such a
# line: the host fails closed until its bundle is upgraded, plan 4b D14).
fence_run() {
  local name="$1" out rc=0 t
  shift
  out="$(env -u SH_WORKER_SELF_FENCE_SECONDS -u SH_EXEC_FSYNC_SECONDS -u SH_RELAY_LIVENESS "$@" "$bin" -fence-times </dev/null 2>"$WORK/fence.log")" || rc=$?
  if ((rc != 0)); then
    error "fence terms: microvm-worker -fence-times with $name exited $rc ($(tail -n 1 "$WORK/fence.log")): the inventory's fence leaves the worker's out"
    return 1
  fi
  if ! t="$(jq -cse 'select(length == 1) | .[0] | select(type == "object") | {selfFenceS, fsyncS, detectS, flushS, freezeS}
      | select(all(.[]; type == "number" and . >= 1 and . == floor)) | map_values(floor)' <<<"$out" 2>/dev/null)"; then
    error "fence terms: microvm-worker -fence-times with $name printed '$(printf '%s' "$out" | tr '\n' ' ' | cut -c 1-200)', not one JSON object of the five whole numbers of seconds: the inventory's fence leaves the worker's out"
    return 1
  fi
  runs+="$t"$'\n'
}

# shared_check: sbx-shared-root.sh check, in a scope of its own, its output a file (see the header);
# an error line when it fails or is not there. With SBX_SHARED only.
shared_check() {
  local sc="$SBX_SHARED_ROOT_SCRIPT" rc=0 scope=() stuck
  if [[ ! -x "$sc" ]]; then
    error "shared root: no sbx-shared-root.sh at $sc (SBX_SHARED_ROOT_SCRIPT; install-host.sh --host-agent installs it): no check opens the gate, and no shared worker is started"
    return 0
  fi
  if command -v "$SYSTEMD_RUN" >/dev/null; then
    # A check scope still active holds a probe stuck in D state (the script ended at its bound): no
    # second one beside it, so a dead mount costs one stuck probe per host, not one per inventory.
    stuck="$(systemctl list-units --type=scope --state=active --no-legend --plain --no-pager 'sbx-shared-check-*.scope' 2>/dev/null |
      awk '$1 ~ /^sbx-shared-check-.*[.]scope$/ { print $1; exit }')" || stuck=''
    if [[ -n "$stuck" ]]; then
      error "shared root: $stuck is still active (a probe stuck in D state on the shared mount?): this check is skipped; the state is read as it is"
      return 0
    fi
    SHARED_CHECKS=$((SHARED_CHECKS + 1))
    scope=("$SYSTEMD_RUN" --scope --quiet --collect "--unit=sbx-shared-check-$(date +%s)-$$-$SHARED_CHECKS" '--description=sbx shared root check (host-agent.sh)' --)
  elif [[ ! -e "$SHARED_STATE_DIR/.agent-no-scope" ]]; then
    say "{\"agent\":\"warning\",\"why\":\"no $SYSTEMD_RUN on PATH: the shared root check runs in this unit's own cgroup, so a probe it leaves stuck in D state can hold the unit (said once per boot)\"}"
    mkdir -p "$SHARED_STATE_DIR" 2>/dev/null && : >"$SHARED_STATE_DIR/.agent-no-scope" 2>/dev/null || true
  fi
  env SBX_SHARED="$SBX_SHARED" SBX_HOST_ID="$SBX_HOST_ID" SBX_ENV_DIR="$SBX_ENV_DIR" SBX_SRV="$SBX_SRV" \
    ${scope[@]+"${scope[@]}"} "$sc" check </dev/null >"$WORK/shared-check.out" 2>&1 || rc=$?
  cat "$WORK/shared-check.out"
  ((rc == 0)) ||
    error "shared root: sbx-shared-root.sh check exited $rc ($(tail -n 1 "$WORK/shared-check.out" | cut -c 1-300)): the gate is left as it was"
}

# shared_status: SHARED_STATE and SHARED_ROOT (the inventory's sharedRoot) from sbx-shared-root.sh
# status; both empty, with an error line, when it fails or prints anything but one object of a known
# state with its since (shared_check says it when the script is not there). With SBX_SHARED only.
shared_status() {
  local sc="$SBX_SHARED_ROOT_SCRIPT" out rc=0
  SHARED_STATE='' SHARED_ROOT=''
  if [[ ! -x "$sc" ]]; then
    shared_unknown "no sbx-shared-root.sh at $sc"
    return 0
  fi
  out="$(env SBX_SHARED="$SBX_SHARED" "$sc" status </dev/null 2>"$WORK/shared-status.err")" || rc=$?
  if ((rc != 0)); then
    shared_unknown "sbx-shared-root.sh status exited $rc ($(tail -n 1 "$WORK/shared-status.err" | cut -c 1-300))"
    error "shared root: $(jq -r .reason <<<"$SHARED_ROOT"): the inventory reports it unknown, and no shared worker is started"
    return 0
  fi
  if ! SHARED_ROOT="$(jq -cse 'select(length == 1) | .[0] | select(type == "object")
      | select(.state == "ok" or .state == "recovering" or .state == "stale" or .state == "unreachable")
      | select((.since | type) == "number" and .since >= 0 and .since == (.since | floor))
      | {state, since} + (if (.reason | type) == "string" and .reason != "" then {reason: .reason[0:500]} else {} end)' <<<"$out" 2>/dev/null)"; then
    shared_unknown "sbx-shared-root.sh status printed '$(printf '%s' "$out" | tr '\n' ' ' | cut -c 1-200)', not one object of a known state (ok, recovering, stale, unreachable) and its since"
    error "shared root: $(jq -r .reason <<<"$SHARED_ROOT"): the inventory reports it unknown, and no shared worker is started"
    return 0
  fi
  SHARED_STATE="$(jq -r .state <<<"$SHARED_ROOT")"
}
# shared_unknown REASON: sharedRoot {state: unknown, since: now, reason}, never left out, so a control
# plane tells a shared root this agent cannot read from an older agent's silence (an unknown shared
# root is never a failover target). SHARED_STATE stays empty: the gate is closed.
shared_unknown() {
  SHARED_ROOT="$(jq -cn --arg r "$1" --argjson t "$(date +%s)" '{state: "unknown", since: $t, reason: $r[0:500]}')"
}

# shared_worker WORKER: the worker runs in shared mode (its env file's SH_WORKSPACE_SHARED neither
# empty nor 0, the janitor's fail-safe rule); one with no env file yet would, as this host has
# SBX_SHARED (install-host.sh writes it into every worker it installs here).
shared_worker() {
  local f="$SBX_ENV_DIR/workers/$1.env" v
  [[ -f "$f" ]] || return 0
  v="$( (grep -E '^SH_WORKSPACE_SHARED=' "$f" 2>/dev/null || true) | tail -n 1 | cut -d= -f2-)"
  [[ -n "$v" && "$v" != 0 ]]
}
# gate_closed WORKER: the shared root's gate is closed to WORKER at this activation (SBX_SHARED set,
# status not ok, a shared worker). gate_holds WORKER: the same, and WORKER is noted as held.
gate_closed() { [[ -n "${SBX_SHARED:-}" && "$SHARED_GATE" != ok ]] && shared_worker "$1"; }
gate_holds() {
  gate_closed "$1" || return 1
  [[ " $HELD " == *" $1 "* ]] || HELD="${HELD:+$HELD }$1"
}
# gate_said: the held line, once per state (see the header), and the summary's count.
gate_said() {
  local n=0 w said st="${SHARED_GATE:-unknown}" f="$SHARED_STATE_DIR/.agent-held"
  if [[ -z "$HELD" ]]; then
    [[ "$SHARED_GATE" != ok ]] || rm -f "$f"
    return 0
  fi
  # Held under an ok status: a start its ExecCondition skipped (start_unit).
  [[ "$st" != ok ]] || st=start_skipped
  for w in $HELD; do n=$((n + 1)); done
  SHARED_SUMMARY=",\"sharedHeld\":$n"
  said="$(cat "$f" 2>/dev/null || true)"
  [[ "$said" != "$st" ]] || return 0
  say "$(jq -cn --arg w "$HELD" --arg st "$st" --argjson r "${SHARED_ROOT:-null}" \
    '{agent: "held", workers: ($w | split(" ")), sharedRoot: ($r // {state: $st}), gate: $st,
      why: "the shared root is not ok: a shared worker starts only behind its open gate (said once per state; stale ends with a reboot)"}')"
  mkdir -p "$SHARED_STATE_DIR" 2>/dev/null && (umask 077 && printf '%s\n' "$st" >"$f") 2>/dev/null || true
}

# The snapshots this host holds, by manifest hash, as template-build.sh's records name them, each
# with whether its worker's unit is running (the control plane counts running workers against
# SBX_ACTIVE_LIMIT and keeps a running build on this host); its limits, with its start limit,
# measured start time and idle grace; and its memory. agentInstall is SBX_AGENT_INSTALL: whether this
# agent installs the run workers it lacks (a build placed here then reads `activating`, not
# not_installed, while it does). preempt is SBX_AGENT_PREEMPT: true (the default) says this agent
# handles the wanted answer's `preempt` list (preemption()), so the control plane may ask this host to
# make room; false (SBX_AGENT_PREEMPT=0, #1211) opts the host out, and it is never asked. copying
# lists the builds this host is copying now (copy_builds: from before the copy starts until its record
# is written or its failure reported), so the control plane never unpublishes a dist copy under a
# running copy; sent by either unit's inventory, empty when none. fence (fence_report) is sent only
# with SBX_SHARED: a host without shared storage has no workspace another host could take over; so is
# sharedRoot (shared_status, after shared_check: see the header).
inventory() {
  local f w r out="$WORK/inventory.json" mem='{}' secs reg='' ver='' FENCE=''
  if memory_report; then mem="$(jq -c '{memory: .}' "$WORK/memory.json")" || mem='{}'; fi
  # The shared root: checked, then its state reported (see the header), before the fence terms.
  if [[ -n "${SBX_SHARED:-}" ]]; then
    shared_check
    shared_status
  fi
  [[ -z "${SBX_SHARED:-}" ]] || fence_report
  secs="$(start_seconds)"
  # The hash of this host's registry, not its name: enough for the control plane to recognise an
  # image written with it (#1141). It is a hash of the name, not the name -- the inventory
  # carries no registry host as text -- though it is unsalted, so a reader of host state can
  # test a guessed name against it. SBX_AGENT_REPORT_REGISTRY=0 leaves it out (#1215).
  [[ -z "${SBX_REGISTRY:-}" || "$SBX_AGENT_REPORT_REGISTRY" == 0 ]] ||
    reg="$(printf '%s' "$SBX_REGISTRY" | tr '[:upper:]' '[:lower:]' | sha256sum | cut -d' ' -f1)"
  # The moca checkout this agent IS: the version the control plane can then show
  # beside the host in `mocactl sbx hosts`, so a control plane / backend version
  # skew is a query, not host archaeology. $SBX_SRV/src is the checkout the
  # installed units run (install-host.sh rewrites /srv/sbx to $SBX_SRV in every
  # unit it installs, so a relocated install reads its own checkout, not the
  # default path); the REPO_ROOT fallback covers a dev run straight from a
  # checkout. A tree that is not a git checkout reports no version, and the
  # control plane drops a value that is not a sha.
  ver="$(git -C "${SBX_SRV:-/srv/sbx}/src" rev-parse --short HEAD 2>/dev/null ||
         git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null)" || ver=''
  {
    printf '{"holds":['
    local sep=''
    while IFS= read -r f; do
      w="$(jq -r '.worker // ""' "$f")" r=false
      if [[ "$w" =~ $WORKER_RE ]] && systemctl is-active --quiet "sbx-worker@$w.service"; then r=true; fi
      printf '%s%s' "$sep" "$(jq -c --argjson r "$r" '{template: .id, manifestHash: .manifest_hash, running: $r}' "$f")"
      sep=','
    done < <(held_records)
    printf '],"copying":%s,"limits":{"activeLimit":%d,"idleLimitSeconds":%d,"buildConcurrency":%d,"diskFreeGb":%d,"diskFloorGb":%d,"startConcurrency":%d,"idleGraceSeconds":%d,"agentInstall":%s,"preempt":%s,"drain":true,"migrate":%s%s%s}%s%s%s%s}' \
      "$(copying_list)" "$SBX_ACTIVE_LIMIT" "$SBX_IDLE_LIMIT_S" "$SBX_BUILD_CONCURRENCY" "$(free_gb)" "$SBX_DISK_FLOOR_GB" \
      "$SBX_START_CONCURRENCY" "$SBX_IDLE_GRACE_S" "$([[ "$SBX_AGENT_INSTALL" == 1 ]] && echo true || echo false)" \
      "$([[ "$SBX_AGENT_PREEMPT" == 1 ]] && echo true || echo false)" \
      "$([[ -x "$MIGRATE_SCRIPT" ]] && echo true || echo false)" "${secs:+,\"startSeconds\":$secs}" \
      "${SBX_SHARED:+,\"shared\":true}" "${FENCE:+,\"fence\":$FENCE}" "${SHARED_ROOT:+,\"sharedRoot\":$SHARED_ROOT}" \
      "${reg:+,\"registrySha256\":\"$reg\"}" "${ver:+,\"version\":\"$ver\"}"
  } | jq -c --argjson m "$mem" '. + $m' >"$out"
  api POST "/v1/hosts/$SBX_HOST_ID/inventory" "$out" >/dev/null
}

report() { # report HANDLE BODY_JSON
  printf '%s' "$2" >"$WORK/report.json"
  api POST "/v1/hosts/$SBX_HOST_ID/builds/$1/report" "$WORK/report.json"
}

# redact: stdin to stdout with registry hosts, account-shaped numbers, URLs and IP addresses masked.
# Build output names the image it pulls in full (build-rootfs.sh), and a private registry's host
# carries its account. The control plane keeps what it is sent, readable by clients and
# append-only in provenance, so nothing that names where an image lives leaves the host. The full
# log stays on the host (SBX_SRV/agent-logs).
redact() {
  # SBX_REGISTRY itself first, exactly, whatever its shape (the patterns below miss a
  # bare dotted name with an uncommon suffix). Then portable ERE (GNU and BSD sed): a host is a
  # dotted name, or localhost, with an optional port.
  local own=()
  [[ -z "${SBX_REGISTRY:-}" ]] || own=(-e "s#$(printf '%s' "$SBX_REGISTRY" | sed 's/[][\.*^$#+?(){}|]/\\&/g')#<registry>#g")
  sed -E ${own[@]+"${own[@]}"} \
    -e 's#https?://[^[:space:]"]+#<url>#g' \
    -e 's#([A-Za-z0-9-]+\.)+[A-Za-z]{2,}(:[0-9]+)?/#<registry>/#g' \
    -e 's#([A-Za-z0-9-]+\.)+(com|io|net|org|dev|cloud)([^A-Za-z0-9.-]|$)#<host>\3#g' \
    -e 's#(^|[^0-9.])([0-9]{1,3}\.){3}[0-9]{1,3}([^0-9.]|$)#\1<ip>\3#g' \
    -e 's#(^|[^0-9])[0-9]{12}([^0-9]|$)#\1<account>\2#g'
}

log_tail() { # log_tail HANDLE FILE: the build log's last 200 lines, redacted, as entries
  tail -n 200 "$2" | redact | jq -Rs '{entries: (split("\n") | map(select(length > 0)) | map({level: "info", step: "build", message: .[0:4096]}))}' \
    >"$WORK/log.json"
  api POST "/v1/hosts/$SBX_HOST_ID/builds/$1/log" "$WORK/log.json" >/dev/null || error "log upload for $1 failed"
}

# The egress-credentials layout install-host.sh writes (its EGRESS_CRED_DIR and egress_dropin):
# credentials are on when the drop-in exists, and the CA a snapshot must trust is the ca.crt beside
# the other credential files. Kept in step with install-host.sh by hand.
egress_dropin() { printf '%s/moca-egress.service.d/sbx-credentials.conf' "$SBX_UNIT_DIR"; }
egress_ca() { printf '%s/egress/ca.crt' "$SBX_ENV_DIR"; }

# fail_claimed HANDLE STEP WHY: a claimed build that the agent cannot carry on with is reported
# failed (best effort), so it does not stay `building`, and count against its owner's queue, until
# cancelled by hand. WHY is the agent's own fixed wording, never a build's output.
fail_claimed() {
  FAILED=$((FAILED + 1))
  report "$1" "$(jq -cn --arg s "$2" --arg m "agent_error: $3" '{event: "failed", step: $s, message: $m}')" >/dev/null ||
    error "report failed for $1 failed"
  say "{\"agent\":\"failed\",\"build\":\"$1\",\"step\":\"$2\",\"code\":\"agent_error\",\"why\":$(jq -Rn --arg w "$3" '$w')}"
}

# build_one JOB_JSON: one claimed build, run in the foreground. Keep it so: build-snapshot.sh binds its
# scope to this service (BindsTo), so a build left running in the background when the pass ends would be
# stopped with it; a concurrent version must `wait` for its builds before the pass exits.
build_one() { # build_one JOB_JSON
  local job="$1" handle tpl spec gate args=() rc=0 snap rec
  handle="$(jq -r .build <<<"$job")" tpl="$(jq -r .template <<<"$job")"
  # A malformed handle cannot be reported on; a good handle with a malformed template id is
  # claimed, so it is reported failed.
  [[ "$handle" =~ $HANDLE_RE ]] || { error 'the control plane handed out a malformed job'; return; }
  CLAIMED=$((CLAIMED + 1))
  [[ "$tpl" =~ $TEMPLATE_ID_RE ]] || { fail_claimed "$handle" job 'the job names a malformed template id'; return; }
  say "{\"agent\":\"claimed\",\"template\":\"$tpl\",\"build\":\"$handle\"}"
  spec="$WORK/$handle.spec.json"
  jq '.spec' <<<"$job" >"$spec"
  gate="$(jq -r '.gateRecord // empty' <<<"$job")"
  if [[ -n "$gate" ]]; then
    local d="${gate##*/}"
    [[ "$d" =~ $DIGEST_RE && "$gate" == "/v1/hosts/$SBX_HOST_ID/blobs/$d" ]] || { fail_claimed "$handle" gate 'the job names a malformed gate record path'; return; }
    api GET "$gate" | jq -r .base64 | base64 --decode >"$WORK/$handle.gate.json" || { fail_claimed "$handle" gate 'the gate record fetch failed'; return; }
    # The bytes must be the ones the policy trusted: their sha256 is the name.
    [[ "sha256:$(sha256sum "$WORK/$handle.gate.json" | cut -d' ' -f1)" == "$d" ]] || { fail_claimed "$handle" gate 'the gate record does not match its digest'; return; }
    args+=(--gate-record "$WORK/$handle.gate.json")
  fi
  [[ -z "${SBX_REGISTRY:-}" ]] || args+=(--registry "$SBX_REGISTRY")
  # With auto-install on (self-serve templates §3.3), the build is named from its handle, not its
  # image digest: <id>-<first 12 hex after "b-">, its worker sbx_<id>_<the same 12>, the name the
  # control plane issues a worker token for.
  [[ "$SBX_AGENT_INSTALL" != 1 ]] || args+=(--build-tag "${handle:2:12}")
  # A spec with egress true on a host with egress credentials on is built to trust the host's CA
  # (#923); template-build.sh refuses --egress-ca for a spec without egress.
  if [[ -f "$(egress_dropin)" ]] && jq -e '.egress == true' "$spec" >/dev/null; then
    [[ -f "$(egress_ca)" ]] || { fail_claimed "$handle" egress 'egress credentials are on but the host has no CA: run install-host.sh --egress'; return; }
    args+=(--egress-ca "$(egress_ca)")
  fi
  report "$handle" '{"event":"building"}' >/dev/null || { fail_claimed "$handle" report 'the building report was not accepted'; return; }
  "$SBX_TEMPLATE_BUILD" "$spec" --kernel "$SBX_KERNEL" ${args[@]+"${args[@]}"} >"$WORK/$handle.log" 2>&1 || rc=$?
  # The full, unredacted log stays on the host (root-only), for whoever runs it; only redacted text
  # leaves (log_tail, the failure report).
  if ! { install -d -m 0700 "$SBX_SRV/agent-logs" && install -m 0600 "$WORK/$handle.log" "$SBX_SRV/agent-logs/$handle.log"; }; then
    error "could not keep the build log of $handle"
  fi
  log_tail "$handle" "$WORK/$handle.log"
  if ((rc != 0)); then
    FAILED=$((FAILED + 1))
    local last
    # A build that died with no output (killed, out of memory) leaves no non-blank line: grep then
    # exits 1, which pipefail and errexit would turn into the end of the whole poll.
    last="$( { grep -v '^[[:space:]]*$' "$WORK/$handle.log" || true; } | tail -n 1 | redact | cut -c1-500)"
    # A fixed code a client can branch on, from template-build.sh's own wording; then the redacted line.
    local code=build_failed
    case "$last" in
    # First: the light image check's refusal (#1224) may name words the later cases match.
    *"the image is refused:"*) code=image_refused ;;
    # Next: build-snapshot.sh's BUILD_VM_MEMORY_BOUND=required refusal (#1320), whose reason may
    # quote systemd-run's own words.
    *"BUILD_VM_MEMORY_BOUND=required, but"*) code=bound_refused ;;
    *"could not pull"* | *"pull"*"denied"* | *"unauthorized"*) code=pull_failed ;;
    *"probe exited"* | *"no match for"* | *"verify command exited"* | *"verify-command exited"*) code=probe_failed ;;
    *"GiB free"* | *"free disk"*) code=disk_floor ;;
    *"spec"*"must"* | *"is not a JSON"*) code=spec_refused ;;
    esac
    # The step a client reads without the code: where the build failed.
    local step=build
    case "$code" in image_refused) step=image ;; bound_refused) step=bound ;; pull_failed) step=pull ;; probe_failed) step=probe ;; disk_floor) step=disk ;; spec_refused) step=spec ;; esac
    report "$handle" "$(jq -cn --arg m "$code: template-build.sh exit $rc: $last" --arg s "$step" '{event: "failed", step: $s, message: $m}')" >/dev/null ||
      error "report failed for $handle failed"
    say "{\"agent\":\"failed\",\"build\":\"$handle\",\"rc\":$rc,\"step\":\"$step\",\"code\":\"$code\"}"
    return
  fi
  # template-build.sh names the snapshot <id>-<first 12 hex of the image digest> (or of the handle,
  # with --build-tag) and writes its record beside the snapshots (its "Names" rule), built now or
  # already built.
  local digest
  digest="$(jq -r .image "$spec")"
  digest="${digest##*@sha256:}"
  if [[ "$SBX_AGENT_INSTALL" == 1 ]]; then
    rec="$SBX_SRV/templates/$tpl-${handle:2:12}.json"
  else
    rec="$SBX_SRV/templates/$tpl-${digest:0:12}.json"
  fi
  [[ -f "$rec" ]] || { fail_claimed "$handle" report 'template-build.sh wrote no template record'; return; }
  # A record that is not JSON or names no snapshot must not end the poll under errexit.
  local name
  name="$(jq -r '.snapshot // empty' "$rec" 2>/dev/null)" || name=''
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { fail_claimed "$handle" report 'the template record names no snapshot'; return; }
  snap="$SBX_SRV/snapshots/$name"
  [[ -f "$snap/manifest.json" ]] || { fail_claimed "$handle" report 'the snapshot has no manifest'; return; }
  # T and S go byte for byte (the control plane checks T against the create and hashes S), so they
  # cannot be redacted: one that names this host's registry is not sent at all.
  if [[ -n "${SBX_REGISTRY:-}" ]] && grep -qF -- "$SBX_REGISTRY" "$rec" "$snap/manifest.json"; then
    FAILED=$((FAILED + 1))
    report "$handle" '{"event":"failed","step":"report","message":"leak_refused: the template record or manifest names this host'"'"'s registry; not sent (name the image without its registry)"}' >/dev/null ||
      error "report failed for $handle failed"
    say "{\"agent\":\"failed\",\"build\":\"$handle\",\"why\":\"leak_refused\"}"
    return
  fi
  local out
  out="$(report "$handle" "$(jq -cn --rawfile t "$rec" --rawfile s "$snap/manifest.json" '{event: "built", templateRecord: $t, manifest: $s}')")" ||
    { fail_claimed "$handle" report 'the built report was not accepted'; return; }
  BUILT=$((BUILT + 1))
  say "{\"agent\":\"reported\",\"build\":\"$handle\",\"outcome\":$(jq -c . <<<"$out")}"
}

# A refusal's CODE is one a control plane can branch on: not_installed, no_record, memfile_mismatch,
# start_failed, worker_tokens_off or not_agent_installable here (an older control plane ignores it). EVENT is attached,
# refused, detached, removed, or (an agent install) installed or install_failed, whose REASON is
# required. REASON is sent redacted (redact), whatever the event: the control plane keeps it,
# readable by clients and append-only in provenance.
worker_report() { # worker_report BUILD_ID EVENT [REASON] [CODE]
  local r=''
  [[ -z "${3:-}" ]] || r="$(printf '%s' "$3" | redact)"
  jq -cn --arg b "$1" --arg e "$2" --arg r "$r" --arg c "${4:-}" \
    '{buildId: $b, event: $e} + (if $r == "" then {} else {reason: $r} end) + (if $c == "" then {} else {code: $c} end)' \
    >"$WORK/worker.json"
  api POST "/v1/hosts/$SBX_HOST_ID/workers/report" "$WORK/worker.json" >/dev/null || error "worker report for $1 failed"
}

# The mean of the last completed starts' seconds ($SBX_SRV/start-seconds), rounded; empty with none.
start_seconds() {
  [[ -s "$SBX_SRV/start-seconds" ]] || return 0
  awk '$1 ~ /^[0-9]+$/ { s += $1; n++ } END { if (n) printf "%d", s / n + 0.5 }' "$SBX_SRV/start-seconds"
}

# The start book (see the header), before this run's starts. Of $SBX_SRV/start-times it keeps the
# starts still in flight, records the time of each one done, and drops the rest (stopped, no longer
# wanted, or, with no `starting` from the control plane, SBX_START_WINDOW_S old). Then sets INFLIGHT,
# the workers starting now, none counted past SBX_START_WINDOW_S (stuck). Reads $WORK/run.tsv (worker, build a line), $WORK/starting.ids and
# $WORK/graced.ids (a graced build is kept running, not wanted: its start, if any, is dropped).
start_book() { # start_book NOW HAS_STARTING
  local now="$1" has="$2" w b t a book="$SBX_SRV/start-times" keep="$WORK/start-times.keep" fin="$WORK/start-seconds.new"
  : >"$keep"; : >"$fin"
  if [[ -f "$book" ]]; then
    while IFS=$'\t' read -r w b t a; do
      [[ "$w" =~ $WORKER_RE && "$b" =~ $BUILD_ID_RE && "$t" =~ ^[0-9]{1,12}$ ]] || continue
      grep -qxF -- "$w"$'\t'"$b" "$WORK/run.tsv" || continue
      # Released before it was seen attached, and kept by the idle grace: no start time to take.
      ! grep -qxF -- "$b" "$WORK/graced.ids" || continue
      systemctl is-active --quiet "sbx-worker@$w.service" || continue
      if ((has == 1)); then
        if grep -qxF -- "$b" "$WORK/starting.ids"; then
          if [[ "$a" == seen ]]; then printf '%s\t%s\t%s\tseen\n' "$w" "$b" "$t"; else printf '%s\t%s\t%s\n' "$w" "$b" "$t"; fi >>"$keep"
        elif [[ "$a" == seen ]] || ((now - t >= SBX_START_WINDOW_S)); then
          # Not started by this agent (timed from when first seen), or done only after it was stuck:
          # neither is a cold start's time.
          say "{\"agent\":\"attached\",\"worker\":\"$w\"}"
        elif ((now >= t)); then
          printf '%s\n' "$((now - t))" >>"$fin"
          say "{\"agent\":\"attached\",\"worker\":\"$w\",\"startSeconds\":$((now - t))}"
        fi
      elif ((now - t < SBX_START_WINDOW_S)); then
        printf '%s\t%s\t%s\n' "$w" "$b" "$t" >>"$keep"
      fi
    done <"$book"
  fi
  rm -f "$book.tmp"
  (umask 077 && cat "$keep" >"$book.tmp") && mv -f "$book.tmp" "$book"
  if [[ -s "$fin" ]]; then
    (umask 077 && cat "$SBX_SRV/start-seconds" "$fin" 2>/dev/null | tail -n 10 >"$SBX_SRV/start-seconds.tmp") || true
    mv -f "$SBX_SRV/start-seconds.tmp" "$SBX_SRV/start-seconds"
  fi
  INFLIGHT=0
  if ((has == 1)); then
    # The control plane's list, whoever started the unit: a listed build whose unit is active, for
    # SBX_START_WINDOW_S from its start. One the book does not hold (started by hand, or before this
    # agent kept a book) is entered as first seen now. Past the window it is stuck (it crash-loops,
    # hangs, or cannot reach the relay): no longer counted, so it holds no start slot, and said.
    while IFS=$'\t' read -r w b; do
      if ! [[ "$w" =~ $WORKER_RE ]] || ! grep -qxF -- "$b" "$WORK/starting.ids"; then continue; fi
      systemctl is-active --quiet "sbx-worker@$w.service" || continue
      t="$(awk -F'\t' -v w="$w" -v b="$b" '$1 == w && $2 == b { print $3; exit }' "$book")"
      if [[ -z "$t" ]]; then
        t="$now"
        if [[ "$b" =~ $BUILD_ID_RE ]]; then
          (umask 077 && printf '%s\t%s\t%s\tseen\n' "$w" "$b" "$now" >>"$book")
        fi
      fi
      if ((now - t >= SBX_START_WINDOW_S)); then
        error "worker $w started $((now - t)) s ago and is not attached: it no longer holds a start slot"
        continue
      fi
      INFLIGHT=$((INFLIGHT + 1))
    done <"$WORK/run.tsv"
  else
    INFLIGHT="$(wc -l <"$book" | tr -d ' ')"
  fi
}

# Records a start in the start book, in place of an earlier one of the same worker.
start_record() { # start_record WORKER BUILD NOW
  local book="$SBX_SRV/start-times"
  (umask 077 && { grep -v -- "^$1"$'\t' "$book" 2>/dev/null || true; printf '%s\t%s\t%s\n' "$1" "$2" "$3"; } >"$book.tmp") &&
    mv -f "$book.tmp" "$book"
}

# record_of BUILD WORKER: this host's own template record of that build (its manifest hash) and worker,
# never a path the control plane sends; nothing when none matches.
record_of() {
  local f
  for f in "$SBX_SRV"/templates/*.json; do
    [[ -f "$f" ]] || continue
    if jq -e --arg b "$1" --arg w "$2" '.schema == "moca-sbx-template/1" and .manifest_hash == $b and .worker == $w' "$f" >/dev/null 2>&1; then
      printf '%s\n' "$f"
      return 0
    fi
  done
}

# installed_worker WORKER: true when the worker counts as installed (self-serve templates §4.1): its env
# file exists, and the manifest has no `agent-installing` line for it (an operator's) or also its
# `agent-installed` line (an agent install that completed). An agent install that died part way (its
# trap never ran) has the first line only, and is installed again.
installed_worker() {
  local m="$SBX_ENV_DIR/manifest"
  [[ -f "$SBX_ENV_DIR/workers/$1.env" ]] || return 1
  ! grep -qxF -- "agent-installing $1" "$m" 2>/dev/null || grep -qE -- "^agent-installed $1( |$)" "$m" 2>/dev/null
}

# write_token WORKER ANSWER_FILE NOW: a token answer ({token, expiresAt}) into
# $SBX_ENV_DIR/workers/<worker>.token and, beside it, .token.times (`<issuedAt> <expiresAt>`, epoch
# seconds; renewal is due at half the life between them), each 0600 and replaced atomically (a .tmp,
# then a rename). Fails, writing nothing, on an answer that is not a token; the token is never printed.
write_token() {
  local tf="$SBX_ENV_DIR/workers/$1.token" tok exp
  tok="$(jq -r '.token | strings' "$2" 2>/dev/null)" || return 1
  exp="$(jq -r '.expiresAt | numbers | floor' "$2" 2>/dev/null)" || return 1
  [[ "$tok" =~ $JWS_RE && ${#tok} -le 8192 && "$exp" =~ ^[0-9]{1,12}$ ]] && ((exp > $3)) || return 1
  [[ -d "$SBX_ENV_DIR/workers" ]] || install -d -m 0700 "$SBX_ENV_DIR/workers" || return 1
  rm -f -- "$tf.tmp" "$tf.times.tmp"
  { (umask 077 && printf '%s' "$tok" >"$tf.tmp") && mv -f -- "$tf.tmp" "$tf"; } || return 1
  { (umask 077 && printf '%s %s\n' "$3" "$exp" >"$tf.times.tmp") && mv -f -- "$tf.times.tmp" "$tf.times"; } || return 1
}

# token_refusal STATUS ANSWER_FILE: a refusal's error code, for a reason: the answer's `error`, or
# no_answer (000), malformed_token (a 200 that is not a token) or no_error_code.
token_refusal() {
  local code
  code="$(jq -r '.error | strings' "$2" 2>/dev/null)" || code=''
  [[ "$code" =~ ^[a-z_]{1,64}$ ]] && { printf '%s' "$code"; return 0; }
  case "$1" in 000) printf no_answer ;; 200) printf malformed_token ;; *) printf no_error_code ;; esac
}

# install_backoff WORKER NOW WHY: the install back-off ($SBX_SRV/install-failed/<worker>, 0600:
# `<epoch s>\t<why>`): the worker's install is not tried again for INSTALL_BACKOFF_S.
install_backoff() {
  local d="$SBX_SRV/install-failed"
  { (umask 077 && mkdir -p "$d" && printf '%s\t%s\n' "$2" "$3" >"$d/$1.tmp") && mv -f -- "$d/$1.tmp" "$d/$1"; } ||
    error "could not write the install back-off of $1"
}

# install_failed WORKER BUILD NOW WHY: an agent install that failed, reported install_failed with WHY,
# its back-off written (install_backoff), an error line.
install_failed() {
  worker_report "$2" install_failed "$4"
  install_backoff "$1" "$3" "$4"
  error "install of $1 failed: $4"
}

# install_worker_agent WORKER BUILD NOW: a wanted worker this host does not have (installed_worker), in
# activation(): installed by the agent with SBX_AGENT_INSTALL=1 (self-serve templates §4.1), refused
# otherwise. Takes one of the caller's start slots (activation()'s `slots`; none left: queued, as a
# start), given back when the install is not run or fails. Each failure is reported and returns.
install_worker_agent() {
  local w="$1" b="$2" now="$3" bo="$SBX_SRV/install-failed/$1" t rec snap st code rc=0 why eg=()
  local tf="$SBX_ENV_DIR/workers/$1.token" ans="$WORK/token-$1.json"
  if [[ "$SBX_AGENT_INSTALL" != 1 ]]; then
    worker_report "$b" refused 'worker not installed on this host (install-host.sh with its setup.sh bundle)' not_installed
    say "{\"agent\":\"refused\",\"worker\":\"$w\",\"why\":\"not installed\"}"
    return 0
  fi
  # A failed install waits INSTALL_BACKOFF_S: no report, no slot. A stamp in the future (the clock
  # went back) has expired, so a wait is never negative and never longer than the back-off.
  if [[ -f "$bo" ]]; then
    t="$(head -n 1 "$bo" 2>/dev/null | cut -f1)" || t=''
    if [[ "$t" =~ ^[0-9]{1,12}$ ]] && ((now >= t && now - t < INSTALL_BACKOFF_S)); then
      # A forbidden token (not_agent_installable, below) backs off too, so a reason that clears (the
      # host's next inventory holds the build) is retried, and the control plane not asked every run.
      why='install failed'
      [[ "$(head -n 1 "$bo" 2>/dev/null | cut -f2)" != 'token refused: 403 forbidden:'* ]] || why='worker token refused'
      say "{\"agent\":\"waiting\",\"worker\":\"$w\",\"why\":\"$why $((now - t)) s ago; retried after $INSTALL_BACKOFF_S s\"}"
      return 0
    fi
  fi
  # The snapshot is this host's own record's, by build and worker; install-host.sh reads the record
  # as templates/<snapshot>.json, so a record by another name is none.
  rec="$(record_of "$b" "$w")"
  snap=''
  [[ -z "$rec" ]] || snap="$(jq -r '.snapshot | strings' "$rec" 2>/dev/null)" || snap=''
  if ! [[ "$snap" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$rec" == "$SBX_SRV/templates/$snap.json" ]]; then
    worker_report "$b" refused 'no template record for this build on this host' no_record
    say "{\"agent\":\"refused\",\"worker\":\"$w\",\"why\":\"no template record\"}"
    return 0
  fi
  # Never installed (and so started) here: a memory file that does not match (memory_report).
  if [[ -s "$WORK/memfile-mismatch" ]] && grep -qxF -- "$b" "$WORK/memfile-mismatch"; then
    memfile_refusal "$w" "$b"
    return 0
  fi
  # This host's own bounds, before a slot or a token: a refused install asks for nothing.
  why="$(agent_guard "$rec")"
  if [[ -n "$why" ]]; then
    worker_report "$b" refused "$why" not_agent_installable
    say "{\"agent\":\"refused\",\"worker\":\"$w\",\"why\":$(jq -n --arg m "$why" '$m')}"
    return 0
  fi
  # An install starts the worker: it takes a start slot, or waits for a later run.
  if ((slots <= 0)); then
    queued=$((queued + 1))
    return 0
  fi
  slots=$((slots - 1))
  st="$(api_status POST "/v1/hosts/$SBX_HOST_ID/workers/$w/token" '' "$ans")"
  code="$(token_refusal "$st" "$ans")"
  if [[ "$st" == 403 && "$code" == worker_tokens_off ]]; then
    slots=$((slots + 1))
    worker_report "$b" refused 'worker not installed: the control plane issues no worker tokens' worker_tokens_off
    say "{\"agent\":\"refused\",\"worker\":\"$w\",\"why\":\"the control plane issues no worker tokens\"}"
    return 0
  fi
  # 403 forbidden: the control plane issues no token for this worker (its id is not named from its
  # build's handle, as with a build registered under an image-digest worker id, or this host's last
  # inventory does not hold the build). No install is tried: refused not_agent_installable with the
  # control plane's message (the build reads not_installed: an operator installs it, or its owner
  # makes a new build), backed off as a failed install is, so a reason that clears is retried.
  if [[ "$st" == 403 && "$code" == forbidden ]]; then
    slots=$((slots + 1))
    why="$(jq -r '.message | strings' "$ans" 2>/dev/null | head -n 1 | tr '\t' ' ' | redact | cut -c1-500)" || why=''
    [[ -n "$why" ]] || why='the control plane issues no worker token for this worker'
    worker_report "$b" refused "$why" not_agent_installable
    install_backoff "$w" "$now" "token refused: $st $code: $why"
    say "{\"agent\":\"refused\",\"worker\":\"$w\",\"why\":$(jq -n --arg m "worker token refused: $why" '$m')}"
    rm -f -- "$ans"
    return 0
  fi
  if [[ "$st" != 200 ]] || ! write_token "$w" "$ans" "$now"; then
    [[ "$st" != 200 ]] || code=malformed_token
    slots=$((slots + 1))
    install_failed "$w" "$b" "$now" "token refused: $st $code"
    return 0
  fi
  rm -f -- "$ans"
  [[ "$(jq -r '.egress' "$rec" 2>/dev/null)" != false ]] || eg=(--no-egress)
  # No --budget-mb: install-host.sh uses 8192 MiB, or the snapshot's one-session minimum,
  # (guest + 32) x 3 + 1024, when that is larger; it computes that from the manifest's
  # guest_ram_mb (the formula the record's min_budget_mb records; install-host.sh never reads that
  # field). No stdin: activation()'s run list is this loop's stdin, and anything install-host.sh
  # read of it would be starts never made.
  "$SBX_INSTALL_HOST" --agent "$SBX_AGENT_BUNDLE" --token-file "$tf" --snapshot "$snap" --no-wait ${eg[@]+"${eg[@]}"} \
    </dev/null >"$WORK/install-$w.log" 2>&1 || rc=$?
  if ((rc == 0)); then
    rm -f -- "$bo"
    INSTALLED=$((INSTALLED + 1)) STARTED=$((STARTED + 1))
    worker_report "$b" installed
    worker_report "$b" attached
    say "{\"agent\":\"installed\",\"worker\":\"$w\"}"
    [[ ! "$b" =~ $BUILD_ID_RE ]] || start_record "$w" "$b" "$now"
    return 0
  fi
  slots=$((slots + 1))
  # install-host.sh's reason: its last `install-host.sh: ` line before the fixed rollback line.
  why="$( { grep -F 'install-host.sh: ' "$WORK/install-$w.log" || true; } |
    { grep -v 'everything it wrote for .* is removed (shared units kept)$' || true; } | tail -n 1 | redact | cut -c1-500)"
  [[ -n "$why" ]] || why="install-host.sh exited $rc"
  # A worker left uninstalled keeps no attach credential: install-host.sh's rollback took the token
  # file, but a refusal in its validation, before the rollback is armed, left it. The retry mints
  # again. The times beside the token go with it.
  [[ -e "$SBX_ENV_DIR/workers/$w.env" ]] || rm -f -- "$tf"
  [[ -e "$tf" ]] || rm -f -- "$tf.times"
  install_failed "$w" "$b" "$now" "$why"
}

# memfile_refusal WORKER BUILD: the build's start refused memfile_mismatch (memory_report), with why:
# its snapshot directory gone, or its memory file not the guest's size.
memfile_refusal() {
  if [[ -s "$WORK/snapshot-missing" ]] && grep -qxF -- "$2" "$WORK/snapshot-missing"; then
    worker_report "$2" refused 'snapshot missing: its snapshot directory is gone on this host (rebuild it)' memfile_mismatch
    say "{\"agent\":\"refused\",\"worker\":\"$1\",\"why\":\"snapshot missing\"}"
  else
    worker_report "$2" refused 'memfile mismatch: its memory file is not guest_ram_mb x 1 MiB on this host' memfile_mismatch
    say "{\"agent\":\"refused\",\"worker\":\"$1\",\"why\":\"memfile mismatch\"}"
  fi
}

# held_worker WORKER: true when a template record this host holds names the worker. The held workers
# are read once per run, on the first call ($WORK/held-workers).
held_worker() {
  local f hw="$WORK/held-workers"
  if [[ ! -f "$hw" ]]; then
    : >"$hw"
    while IFS= read -r f; do
      jq -r '.worker | strings' "$f" 2>/dev/null >>"$hw" || true
    done < <(held_records)
  fi
  grep -qxF -- "$1" "$hw"
}

# renew_tokens NOW: token renewal at half life (self-serve templates §4.3), in activation(). For each
# `agent-installed <worker>` manifest line whose worker is installed (installed_worker), whose
# .token.times says half its life is gone (or is missing or malformed), and whose build this host
# still holds (held_worker), a new token replaces both files (write_token). A refusal, or no answer,
# leaves them (the worker runs on with its old token, retried next run): an error line per worker,
# nothing reported. A 403 or 404 refusal (worker tokens turned off, or a build the control plane no
# longer issues for, as a retired build still running) is said once per worker until the answer
# changes: $SBX_SRV/renew-refused/<worker> holds the answer said (`<status> <code>`), removed by a
# renewal or an answer that is not a 403 or 404 (no answer, a 5xx), which is said every run. An
# operator's worker has no agent lines, so it is never renewed. It runs whatever SBX_AGENT_INSTALL
# and the install bounds say (they govern installs only, #1212); SBX_AGENT_RENEW=0 skips it.
renew_tokens() {
  local now="$1" m="$SBX_ENV_DIR/manifest" w iss exp tf due
  [[ "$SBX_AGENT_RENEW" == 1 && -f "$m" ]] || return 0
  rm -f -- "$WORK/held-workers"
  while read -r _ w _; do
    [[ "$w" =~ $WORKER_RE ]] && installed_worker "$w" || continue
    # The cheap check first: the times file; the held set last.
    tf="$SBX_ENV_DIR/workers/$w.token" iss='' exp='' due=1
    { read -r iss exp _ <"$tf.times"; } 2>/dev/null || true
    if [[ "$iss" =~ ^[0-9]{1,12}$ && "$exp" =~ ^[0-9]{1,12}$ ]] && ((exp > iss && now < iss + (exp - iss) / 2)); then
      due=0
    fi
    ((due)) && held_worker "$w" || continue
    renew_worker "$w" "$now" || true
  done < <(grep '^agent-installed ' "$m" 2>/dev/null || true)
}

# renew_worker WORKER NOW [WHY]: one renewal of an agent-installed worker's token (renew_tokens' and
# start_unit's): a new token replaces both files (write_token) and `renewed` is said (with WHY when
# given); a refusal, or no answer, leaves them, with renew_tokens' error lines and renew-refused
# bookkeeping. False when the token was not replaced.
renew_worker() {
  local w="$1" now="$2" why="${3:-}" st code ans="$WORK/renew-$1.json" off="$SBX_SRV/renew-refused/$1" rc=1
  st="$(api_status POST "/v1/hosts/$SBX_HOST_ID/workers/$w/token" '' "$ans")"
  if [[ "$st" == 200 ]] && write_token "$w" "$ans" "$now"; then
    rm -f -- "$off"
    if [[ -n "$why" ]]; then say "{\"agent\":\"renewed\",\"worker\":\"$w\",\"why\":\"$why\"}"; else say "{\"agent\":\"renewed\",\"worker\":\"$w\"}"; fi
    rc=0
  else
    code="$(token_refusal "$st" "$ans")"
    [[ "$st" != 200 ]] || code=malformed_token
    if [[ "$st" == 403 || "$st" == 404 ]]; then
      if [[ "$(head -n 1 "$off" 2>/dev/null)" != "$st $code" ]]; then
        error "token renewal for $w refused: $st $code; the old token stays"
        { (umask 077 && mkdir -p "$SBX_SRV/renew-refused" && printf '%s\n' "$st $code" >"$off.tmp") && mv -f -- "$off.tmp" "$off"; } || true
      fi
    else
      rm -f -- "$off"
      error "token renewal for $w refused: $st $code; the old token stays"
    fi
  fi
  rm -f -- "$ans"
  return "$rc"
}

# stale_defaults: with SBX_AGENT_INSTALL=1, the agent-installed workers (installed_worker, a build
# this host holds) whose `agent-installed <id> <sha>` line names another worker-defaults.env than
# the bundle's now, one a line, into $WORK/stale-defaults (empty otherwise), for reinstall_stale and
# the start loop, which leaves a stopped one to it.
stale_defaults() {
  local m="$SBX_ENV_DIR/manifest" w sha cur stale="$WORK/stale-defaults"
  : >"$stale"
  [[ "$SBX_AGENT_INSTALL" == 1 && -f "$m" ]] || return 0
  cur="$(sha256sum <"$SBX_AGENT_BUNDLE/worker-defaults.env" 2>/dev/null | cut -d' ' -f1)" || cur=''
  [[ -n "$cur" ]] || return 0
  rm -f -- "$WORK/held-workers"
  while read -r _ w sha _; do
    [[ "$w" =~ $WORKER_RE && -n "$sha" && "$sha" != "$cur" ]] && installed_worker "$w" && held_worker "$w" || continue
    printf '%s\n' "$w" >>"$stale"
  done < <(grep '^agent-installed ' "$m" 2>/dev/null || true)
}

# drain_if_idle WORKER: asks the worker itself, over its control socket (step 2's interface), to drain
# if it runs no command and holds no lease-mode VM. Prints `drained` on {"drained":true}, `busy` on
# anything else: {"drained":false,...}, no socket, an error, a timeout (a non-zero curl exit). A drain
# with no stop after it undoes itself after 30 s, worker side. A plain-HTTP call over a unix socket:
# no --proto =https, no token.
drain_if_idle() {
  local out
  out="$(curl -fsS --max-time 5 --unix-socket "/run/sbx/workers/$1/control.sock" -X POST http://localhost/drain-if-idle 2>/dev/null)" ||
    { printf busy; return 0; }
  if jq -e '.drained == true' >/dev/null 2>&1 <<<"$out"; then printf drained; else printf busy; fi
}

# preemption WANTED_JSON: the wanted answer's `preempt` list (self-serve templates §7.3), in
# activation() after the stops and before the starts. For each entry whose worker unit is active, the
# worker is asked to drain (drain_if_idle) and stopped only once it did: reported `detached` with
# reason `preempted`. A worker that is busy (or does not answer) is reported `preempt_refused`, code
# busy, and left running; so is one that drained and whose stop failed (an error line too: its drain
# undoes itself after 30 s, so nothing is half-stopped). The workers stopped here go to
# $WORK/preempted: the start loop never starts them in this run, though the answer it applies still
# lists them in `run`. A control plane that sends no `preempt` (older) asks nothing. With
# SBX_AGENT_PREEMPT=0 the inventory said `preempt: false`, so a control plane sends none; an entry
# sent anyway is refused: `preempt_refused` (code busy, the one code the report takes for it, and a
# reason naming the setting), with no drain-if-idle and no stop, whatever its unit's state (#1211).
preemption() {
  local w b unit f
  : >"$WORK/preempted"
  : >"$WORK/preempt.skipped"
  while IFS=$'\t' read -r w b; do
    [[ "$w" =~ $WORKER_RE && "$b" =~ $BUILD_ID_RE ]] || { error 'a worker or build id to preempt is malformed'; continue; }
    if [[ "$SBX_AGENT_PREEMPT" == 0 ]]; then
      worker_report "$b" preempt_refused 'preemption is off on this host (SBX_AGENT_PREEMPT=0)' busy
      say "{\"agent\":\"preempt_refused\",\"worker\":\"$w\",\"why\":\"SBX_AGENT_PREEMPT=0\"}"
      continue
    fi
    # Drained instead (drain_builds, before this): the preempt ask ages out, and the release frees the room.
    # Said once while it holds: a marker beside the drain files (a dot name, which no drain pass reads).
    if grep -qxF -- "$w" "$WORK/drain.workers" 2>/dev/null; then
      printf '%s\n' "$w" >>"$WORK/preempt.skipped"
      if [[ ! -e "$SBX_SRV/drain/.preempt-skipped-$w" ]]; then
        say "{\"agent\":\"preempt_skipped\",\"worker\":\"$w\",\"why\":\"draining\"}"
        mkdir -p "$SBX_SRV/drain" && : >"$SBX_SRV/drain/.preempt-skipped-$w" || true
      fi
      continue
    fi
    # A migration's worker is its steps' alone: never preempted.
    if grep -qxF -- "$w" "$WORK/migrate.workers" 2>/dev/null; then continue; fi
    unit="sbx-worker@$w.service"
    systemctl is-active --quiet "$unit" || continue
    if [[ "$(drain_if_idle "$w")" != drained ]]; then
      worker_report "$b" preempt_refused busy busy
      say "{\"agent\":\"preempt_refused\",\"worker\":\"$w\",\"why\":\"busy\"}"
      continue
    fi
    if systemctl stop "$unit"; then
      PREEMPTED=$((PREEMPTED + 1)) STOPPED=$((STOPPED + 1))
      printf '%s\n' "$w" >>"$WORK/preempted"
      worker_report "$b" detached preempted
      say "{\"agent\":\"preempted\",\"worker\":\"$w\"}"
    else
      worker_report "$b" preempt_refused '' busy
      error "stop $unit failed after it drained: not preempted (its drain undoes itself)"
    fi
  done < <(jq -r 'if (.preempt | type) == "array" then .preempt[] | [.worker, .buildId] | @tsv else empty end' <<<"$1")
  # A skip that no longer holds is said again the next time it does.
  for f in "$SBX_SRV"/drain/.preempt-skipped-*; do
    [[ -e "$f" ]] || continue
    grep -qxF -- "${f##*/.preempt-skipped-}" "$WORK/preempt.skipped" || rm -f -- "$f"
  done
}

# The maintenance drain (host failover §6.5, plan 4c D5): the wanted answer's `drain` lists the
# builds the control plane is moving off this draining host, each {worker, buildId, ownerEpoch,
# graceSeconds, since}. In activation() after the stops and before preemption (drain_builds), for
# each such worker:
#   - not shared here (no SBX_SHARED, or its env file's SH_WORKSPACE_SHARED is 0: its workspaces are
#     not on the shared root): `drain_failed` not_shared, nothing asked. Behind the shared root's
#     closed gate: held (gate_holds), neither asked nor released.
#   - its unit active: asked over its control socket, POST /drain {"graceSeconds":N}, every run until
#     it answers drained (the worker's close step runs on an ask). `draining` is said on a change of
#     its counts. Drained: `systemctl stop`, then the stop is checked (drain_attest): the unit
#     inactive, Result success, ExecMainStatus 0 (a fence after the worker's own checks exits 76, a
#     relay loss 75), NRestarts and InvocationID as when it was first asked, and both cgroups empty
#     (the unit's, sbx.slice/sbx-<id>.slice/sbx-worker@<id>.service, and every pool-N beside it).
#     Then `released` {buildId, ownerEpoch} for each of its builds, the gate read again just before.
#   - its unit inactive and never asked: released `idle` when both cgroups are empty, the gate (read
#     again) ok, and its last exit clean (success/0) or followed by a cut (cut_since_exit: on a host
#     with the recovery marker, the gate's ok since later than the unit's InactiveEnterTimestamp, so a
#     recovery cut the mount and probed it again after the exit).
#   - asked before, and since then its unit restarted (NRestarts or its InvocationID changed: systemd's
#     Restart=on-failure starts a fresh worker that is not draining): never released, the new process
#     never asked: `drain_failed` unit_failed: restarted. Ended (a fence, a crash, a stop not ours):
#     released idle only after a cut since its exit, as above; otherwise unit_failed (an unarmed
#     host's always).
#   - anything else is `drain_failed` with a reason: worker_too_old (an HTTP error: an older worker has
#     no /drain), no_answer (no socket, a timeout, an answer that is not one), unit_failed: <Result>/
#     <ExecMainStatus> (or `restarted`, `active`, `stop failed`), cgroup_left. The control plane holds
#     the build and lists it in `run` again; while it lists it in `drain` still (it restarted and forgot
#     the failure) the report is sent again every run, the line said once, and the worker not asked
#     again. A drain whose since or grace is not the failed one's (an undrain and a drain, or an
#     edited grace; an edit keeps since) is a new attempt, from a fresh NRestarts/InvocationID.
#   - the release (POST /v1/hosts/<id>/workers/report): 200 moved, said `released`, counted in the
#     summary ("drained"); 409 release_refused stale or missing, forgotten; any other refusal (live,
#     a hold) or no answer kept, and sent again next run after the same checks of the stop, until it
#     is taken or the build leaves `drain`. Each refusal said once.
#   - $SBX_SRV/drain/<worker> (0600) remembers the ask, written before it: one line per build,
#     <buildId> <ownerEpoch> <asked at> <NRestarts> <InvocationID> <phase> <said> <since>:<grace>,
#     tab-separated (`-` for an empty field), the worker's fields alike on every line: phase asked,
#     stopped (drained, stopped and checked, its release not taken yet), idle (released idle, not
#     taken yet) or failed:<reason>; said the last line said for the build; the last field the
#     drain's identity. A build whose release moved it, or was refused stale or missing, leaves the
#     file; the last one removes it.
# A worker with a drain file that the answer no longer lists in `drain` (an undrain, a drain_failed
# or refused release the control plane now holds: back in `run`) is undone (drain_undo): unit not
# active, the file goes, and the start loop starts it as any `run` worker; active, DELETE /drain:
# {"undone":true} (or an HTTP error: an older worker never drained), the file goes; anything else
# (it closed, or no answer), it is stopped (reported `detached`) and the file goes, so the start
# loop starts it in the same run. A shared worker behind a closed gate is left to the recovery, its
# file kept; one answering {"undone":false,"state":"fencing"} is left to its fence's exit, its file
# kept, and neither undo nor sweep stops it (#1471). A drain file lost (or this run's first
# activation after a restart of the agent): on a shared host, the first activation of a run also
# sends DELETE /drain to each running shared `run` worker with no drain file (drain_sweep), and
# stops one that answers {"undone":false} as above (one the answer lists in `preempt` is left to
# preemption until it no longer does). A worker listed in both `preempt` and `drain` is drained, not
# preempted (the preempt ask ages out; said once while it holds), nor reinstalled for changed
# defaults (reinstall_stale), nor started.
DRAINED=0 DRAIN_SWEPT='' WHY=''
DL_B=() DL_E=() DL_S=() D_ASKED='' D_NR='' D_INV='' D_PHASE='' D_DRAIN='' GATE_SINCE=''
U_ACTIVE='' U_RESULT='' U_STATUS='' U_NR='' U_INV=''

# drain_ctl WORKER POST GRACE | drain_ctl WORKER DELETE: the worker's /drain (D4); its answer on
# stdout, curl's exit (22: an HTTP error) the status. Plain HTTP over a unix socket, as drain_if_idle.
drain_ctl() {
  if [[ "$2" == POST ]]; then
    curl -fsS --max-time 5 --unix-socket "/run/sbx/workers/$1/control.sock" -X POST -d "{\"graceSeconds\":$3}" http://localhost/drain 2>/dev/null
  else
    curl -fsS --max-time 5 --unix-socket "/run/sbx/workers/$1/control.sock" -X DELETE http://localhost/drain 2>/dev/null
  fi
}

# unit_props UNIT: U_ACTIVE, U_RESULT, U_STATUS, U_NR and U_INV from systemctl show, read by name
# (systemd prints them in its own order); each empty when systemctl does not say.
unit_props() {
  local k v
  U_ACTIVE='' U_RESULT='' U_STATUS='' U_NR='' U_INV=''
  while IFS='=' read -r k v; do
    case "$k" in
    ActiveState) U_ACTIVE="$v" ;;
    Result) U_RESULT="$v" ;;
    ExecMainStatus) U_STATUS="$v" ;;
    NRestarts) U_NR="$v" ;;
    InvocationID) U_INV="$v" ;;
    esac
  done < <(systemctl show -p ActiveState -p Result -p ExecMainStatus -p NRestarts -p InvocationID "$1" 2>/dev/null || true)
}

# cg_populated DIR: the cgroup holds a process (sbx-shared-root.sh's and reap-vms.sh's rule); no
# directory, none.
cg_populated() {
  local line
  [[ -d "$1" ]] || return 1
  if [[ -f "$1/cgroup.events" ]]; then
    while IFS= read -r line; do
      [[ "$line" == 'populated 0' ]] && return 1
      [[ "$line" == 'populated 1' ]] && return 0
    done <"$1/cgroup.events"
  fi
  [[ -s "$1/cgroup.procs" ]] || return 1
  grep -q '[0-9]' "$1/cgroup.procs"
}
# cgroup_left WORKER: the worker's unit cgroup or a pool-N VM cgroup beside it holds a process.
cgroup_left() {
  local s="${SBX_SYS_ROOT%/}/sys/fs/cgroup/sbx.slice/sbx-$1.slice" d
  cg_populated "$s/sbx-worker@$1.service" && return 0
  for d in "$s"/pool-*; do
    [[ "${d##*/}" =~ ^pool-[0-9]+$ ]] || continue
    cg_populated "$d" && return 0
  done
  return 1
}

# dload WORKER: its drain file into DL_B/DL_E/DL_S (per build) and D_* (the worker's, from the first
# line); false when it has none.
dload() {
  local f="$SBX_SRV/drain/$1" b e a n i p s d
  DL_B=() DL_E=() DL_S=() D_ASKED='' D_NR='' D_INV='' D_PHASE='' D_DRAIN=''
  [[ -f "$f" ]] || return 1
  while IFS=$'\t' read -r b e a n i p s d; do
    [[ "$b" =~ $BUILD_ID_RE && "$e" =~ ^[0-9]{1,15}$ && -n "$p" ]] || continue
    if ((${#DL_B[@]} == 0)); then D_ASKED="${a#-}" D_NR="${n#-}" D_INV="${i#-}" D_PHASE="$p" D_DRAIN="${d#-}"; fi
    DL_B+=("$b") DL_E+=("$e") DL_S+=("${s:--}")
  done <"$f"
  ((${#DL_B[@]} > 0))
}
# dsave WORKER: DL_* and D_* back into its drain file (0600, replaced whole); no build left, the file
# goes. Fails when it cannot be written.
dsave() {
  local f="$SBX_SRV/drain/$1" k
  if ((${#DL_B[@]} == 0)); then rm -f -- "$f"; return 0; fi
  mkdir -p "$SBX_SRV/drain" || return 1
  (
    umask 077
    for ((k = 0; k < ${#DL_B[@]}; k++)); do
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "${DL_B[$k]}" "${DL_E[$k]}" "${D_ASKED:--}" "${D_NR:--}" "${D_INV:--}" "$D_PHASE" "${DL_S[$k]:--}" "${D_DRAIN:--}"
    done >"$f.tmp"
  ) && mv -f -- "$f.tmp" "$f"
}
# dsync ENTRIES: DL_* become this answer's builds for the worker (ENTRIES: `<buildId>\t<ownerEpoch>`
# lines), each keeping what was said for it.
dsync() {
  local b e k s nb=() ne=() ns=()
  while IFS=$'\t' read -r b e; do
    s=-
    for ((k = 0; k < ${#DL_B[@]}; k++)); do [[ "${DL_B[$k]}" != "$b" ]] || s="${DL_S[$k]}"; done
    nb+=("$b") ne+=("$e") ns+=("$s")
  done <"$1"
  DL_B=(${nb[@]+"${nb[@]}"}) DL_E=(${ne[@]+"${ne[@]}"}) DL_S=(${ns[@]+"${ns[@]}"})
}

# drain_fail WORKER REASON: `drain_failed` REASON for each of its builds not yet told it (a report
# not taken is sent again next run), one line; the phase failed: never asked or released again.
drain_fail() {
  local w="$1" k new=0
  D_PHASE="failed:$2"
  for ((k = 0; k < ${#DL_B[@]}; k++)); do
    jq -cn --arg b "${DL_B[$k]}" --arg r "$2" '{buildId: $b, event: "drain_failed", reason: $r}' >"$WORK/drain-report.json"
    if api POST "/v1/hosts/$SBX_HOST_ID/workers/report" "$WORK/drain-report.json" >/dev/null; then
      [[ "${DL_S[$k]}" == failed ]] || DL_S[$k]=failed new=1
    else
      error "drain_failed report for ${DL_B[$k]} (worker $w) failed: sent again next run"
    fi
  done
  ((new == 0)) || say "$(jq -cn --arg w "$w" --arg r "$2" '{agent: "drain_failed", worker: $w, why: $r}')"
  dsave "$w" || error "the drain file of worker $w could not be written"
}

# drain_attest WORKER: the stop is clean (see above); WHY says what is not.
drain_attest() {
  unit_props "sbx-worker@$1.service"
  WHY=''
  if [[ "$U_ACTIVE" != inactive && "$U_ACTIVE" != failed ]]; then WHY="unit_failed: ${U_ACTIVE:-unknown}"
  elif [[ "$U_NR" != "$D_NR" ]] || inv_moved; then WHY='unit_failed: restarted'
  elif [[ "$U_RESULT" != success || "$U_STATUS" != 0 ]]; then WHY="unit_failed: ${U_RESULT:-unknown}/${U_STATUS:-unknown}"
  elif cgroup_left "$1"; then WHY=cgroup_left
  fi
  [[ -z "$WHY" ]]
}
# inv_moved: the unit's InvocationID is not the one asked. systemd keeps a unit's InvocationID once it
# is inactive or failed (unit.c clears it only when a start acquires the next), so a process started
# after the ask and then stopped is told from the asked one stopped. Unknown on either side: not moved
# (NRestarts still decides).
inv_moved() { [[ -n "$D_INV" && -n "$U_INV" && "$U_INV" != "$D_INV" ]]; }

# gate_fresh WORKER: the shared root's status read again (a gate that closed during this activation
# holds the release: gate_holds), with GATE_SINCE its since. False when it holds WORKER.
gate_fresh() {
  shared_status
  SHARED_GATE="$SHARED_STATE"
  GATE_SINCE="$(jq -r '.since | numbers' <<<"$SHARED_ROOT" 2>/dev/null)" || GATE_SINCE=''
  ! gate_holds "$1"
}
# cut_since_exit UNIT: the shared root was cut and probed again after the unit went inactive: the
# recovery marker is there and the gate's ok since (gate_fresh) is later than the unit's
# InactiveEnterTimestamp (the exit, its ExecStopPost VM reap included; systemd's unix form, @<s>, so
# an older systemd that cannot print it fails this). Then whatever the dead worker left unsynced was
# discarded by the cut (§9.4), so its exit code no longer matters to a release.
cut_since_exit() {
  local t
  [[ -f "$SHARED_STATE_DIR/armed" && "$SHARED_GATE" == ok && "$GATE_SINCE" =~ ^[0-9]+$ ]] || return 1
  t="$(systemctl show --timestamp=unix -p InactiveEnterTimestamp --value "$1" 2>/dev/null)" || return 1
  [[ "$t" =~ ^@([0-9]+) ]] || return 1
  ((GATE_SINCE > BASH_REMATCH[1]))
}

# drain_release WORKER IDLE: `released` {buildId, ownerEpoch[, idle]} for each of its builds, once the
# stop is attested (above); the answer decides what is kept (see above).
drain_release() {
  local w="$1" k code reason to ne nb=() nE=() nS=()
  # The gate read again just before: one closed since this activation's read holds the release.
  if ! gate_fresh "$w"; then
    dsave "$w" || error "the drain file of worker $w could not be written"
    return 0
  fi
  for ((k = 0; k < ${#DL_B[@]}; k++)); do
    jq -cn --arg b "${DL_B[$k]}" --argjson e "${DL_E[$k]}" --argjson i "$2" \
      '{buildId: $b, event: "released", ownerEpoch: $e} + (if $i then {idle: true} else {} end)' >"$WORK/drain-report.json"
    code="$(api_status POST "/v1/hosts/$SBX_HOST_ID/workers/report" "$WORK/drain-report.json" "$WORK/drain-answer.json")"
    if [[ "$code" == 200 ]]; then
      to="$(jq -r '.moved | strings' "$WORK/drain-answer.json" 2>/dev/null)" || to=''
      ne="$(jq -r '.ownerEpoch | numbers' "$WORK/drain-answer.json" 2>/dev/null)" || ne=''
      DRAINED=$((DRAINED + 1))
      say "$(jq -cn --arg w "$w" --arg t "$to" --arg e "$ne" '{agent: "released", worker: $w, to: $t, ownerEpoch: ($e | tonumber? // null)}')"
      continue
    fi
    reason=''
    [[ "$code" != 409 ]] || reason="$(jq -r 'select(.error == "release_refused") | .reason | strings' "$WORK/drain-answer.json" 2>/dev/null)" || reason=''
    if [[ -z "$reason" ]]; then
      error "the release of build ${DL_B[$k]} (worker $w) was not taken (HTTP $code): sent again next run"
      nb+=("${DL_B[$k]}") nE+=("${DL_E[$k]}") nS+=("${DL_S[$k]}")
      continue
    fi
    [[ "${DL_S[$k]}" == "refused:$reason" ]] ||
      say "$(jq -cn --arg w "$w" --arg r "$reason" '{agent: "release_refused", worker: $w, reason: $r}')"
    case "$reason" in
    stale | missing) ;;
    *) nb+=("${DL_B[$k]}") nE+=("${DL_E[$k]}") nS+=("refused:$reason") ;;
    esac
  done
  DL_B=(${nb[@]+"${nb[@]}"}) DL_E=(${nE[@]+"${nE[@]}"}) DL_S=(${nS[@]+"${nS[@]}"})
  dsave "$w" || error "the drain file of worker $w could not be written"
}

# drain_worker WORKER GRACE ENTRIES: one drain entry's worker (see above); ENTRIES its builds.
drain_worker() {
  local w="$1" unit="sbx-worker@$1.service" out rc st said k
  dload "$w" || true
  dsync "$3"
  # A failed drain listed again: the same drain (its since and grace as when it failed: a control
  # plane that restarted and forgot the failure) is told the failure again, every run it is listed;
  # another one (an undrain and a drain, or an edited grace) is a new attempt, from a fresh baseline.
  if [[ "$D_PHASE" == failed:* && "$D_DRAIN" != "$4" ]]; then
    D_ASKED='' D_NR='' D_INV='' D_PHASE=''
    for ((k = 0; k < ${#DL_S[@]}; k++)); do DL_S[$k]=-; done
  fi
  [[ -n "$D_PHASE" ]] || D_DRAIN="$4"
  if [[ -z "${SBX_SHARED:-}" ]] || ! shared_worker "$w"; then
    drain_fail "$w" not_shared
    return 0
  fi
  case "$D_PHASE" in failed:*) drain_fail "$w" "${D_PHASE#failed:}"; return 0 ;; esac
  # The gate: a shared worker (all that get past the check above) is neither asked nor released, nor
  # its release sent again, while the shared root is not ok; drain_release reads it again before
  # each release.
  ! gate_holds "$w" || return 0
  if [[ "$D_PHASE" == stopped ]]; then
    if drain_attest "$w"; then drain_release "$w" false; else drain_fail "$w" "$WHY"; fi
    return 0
  fi
  unit_props "$unit"
  if [[ "$D_PHASE" == asked ]]; then
    # Asked before: the same process, or never released (a restart starts a worker that is not draining).
    if [[ "$U_NR" != "$D_NR" ]] || inv_moved; then
      drain_fail "$w" 'unit_failed: restarted'; return 0
    fi
    case "$U_ACTIVE" in
    active) ;;
    inactive | failed)
      # It ended mid-drain (a fence, a crash, a stop not ours): released idle only when the shared
      # root was cut and probed again since; otherwise, an unarmed host's included, it failed.
      if cgroup_left "$w"; then drain_fail "$w" cgroup_left; return 0; fi
      gate_fresh "$w" || return 0
      if cut_since_exit "$unit"; then D_PHASE=idle; drain_release "$w" true; return 0; fi
      drain_fail "$w" "unit_failed: ${U_RESULT:-unknown}/${U_STATUS:-unknown}"
      return 0 ;;
    *) return 0 ;; # activating, deactivating: the next run
    esac
  else
    case "$U_ACTIVE" in
    active)
      # The first ask: its file first, so an ask is never made that this host forgets.
      D_ASKED="$(date +%s)" D_NR="$U_NR" D_INV="$U_INV" D_PHASE=asked
      for ((k = 0; k < ${#DL_S[@]}; k++)); do DL_S[$k]=-; done
      dsave "$w" || { error "the drain file of worker $w could not be written: not asked to drain"; return 0; }
      ;;
    inactive | failed)
      # Never asked, nothing runs: released idle on empty cgroups, an open gate, and a last exit that
      # was clean (success/0) or one the shared root was cut and probed again after.
      if cgroup_left "$w"; then D_PHASE=idle; drain_fail "$w" cgroup_left; return 0; fi
      gate_fresh "$w" || return 0
      if [[ "$U_RESULT" == success && "$U_STATUS" == 0 ]] || cut_since_exit "$unit"; then
        D_PHASE=idle
        drain_release "$w" true
      else
        drain_fail "$w" "unit_failed: ${U_RESULT:-unknown}/${U_STATUS:-unknown}"
      fi
      return 0 ;;
    *) return 0 ;;
    esac
  fi
  rc=0
  out="$(drain_ctl "$w" POST "$2")" || rc=$?
  if ((rc == 22)); then drain_fail "$w" worker_too_old; return 0; fi
  st="$(jq -r 'select(type == "object") | .state | strings' <<<"$out" 2>/dev/null)" || st=''
  if ((rc != 0)) || [[ "$st" != draining && "$st" != drained ]]; then drain_fail "$w" no_answer; return 0; fi
  if [[ "$st" == draining ]]; then
    said="draining:$(jq -r '"\(.inFlight):\(.leaseVMs)"' <<<"$out" 2>/dev/null)" || said=draining
    if [[ "${DL_S[0]}" != "$said" ]]; then
      say "$(jq -c --arg w "$w" '{agent: "draining", worker: $w, inFlight, leaseVMs}' <<<"$out")"
      DL_S[0]="$said"
    fi
    dsave "$w" || error "the drain file of worker $w could not be written"
    return 0
  fi
  # Drained: stopped here, and the stop checked before anything is released.
  if ! systemctl stop "$unit"; then drain_fail "$w" 'unit_failed: stop failed'; return 0; fi
  STOPPED=$((STOPPED + 1))
  say "{\"agent\":\"stopped\",\"worker\":\"$w\",\"was\":\"drained\"}"
  if ! drain_attest "$w"; then drain_fail "$w" "$WHY"; return 0; fi
  D_PHASE=stopped
  dsave "$w" || { error "the drain file of worker $w could not be written: its release waits"; return 0; }
  drain_release "$w" false
}

# drain_builds WANTED_JSON: the answer's `drain` (see above); its workers go to $WORK/drain.workers,
# which preemption and the start loop leave alone.
drain_builds() {
  local w b e g d
  : >"$WORK/drain.workers"
  : >"$WORK/drain.tsv"
  # A field of the wrong type is `-`, which no check below takes.
  jq -r 'if (.drain | type) == "array" then .drain[]
      | if (.worker | type) == "string" and (.buildId | type) == "string" and (.ownerEpoch | type) == "number" and (.graceSeconds | type) == "number"
          and (.since | type) == "number"
        then [.worker, .buildId, (.ownerEpoch | tostring), (.graceSeconds | tostring), (.since | tostring)] else ["-", "-", "-", "-", "-"] end | @tsv
    else empty end' <<<"$1" 2>/dev/null >"$WORK/drain.all" || : >"$WORK/drain.all"
  while IFS=$'\t' read -r w b e g d; do
    if ! [[ "$w" =~ $WORKER_RE && "$b" =~ $BUILD_ID_RE && "$e" =~ ^(0|[1-9][0-9]{0,14})$ && "$g" =~ ^(0|[1-9][0-9]{0,3})$ &&
      "$d" =~ ^(0|[1-9][0-9]{0,14})$ ]] || ((g > 3600)); then
      error 'a drain entry is malformed: worker, buildId, a whole ownerEpoch, graceSeconds 0-3600 and a whole since'
      continue
    fi
    printf '%s\t%s\t%s\t%s\t%s\n' "$w" "$g" "$b" "$e" "$d" >>"$WORK/drain.tsv"
    grep -qxF -- "$w" "$WORK/drain.workers" || printf '%s\n' "$w" >>"$WORK/drain.workers"
  done <"$WORK/drain.all"
  # Per worker, in the answer's order; a worker's grace and since are its first entry's, and the two
  # are its drain's identity (an edit keeps since; an undrain and a drain, or a grace edit, changes it).
  while IFS= read -r w; do
    awk -F '\t' -v w="$w" '$1 == w { print $3 "\t" $4 }' "$WORK/drain.tsv" >"$WORK/drain.entries"
    g="$(awk -F '\t' -v w="$w" '$1 == w { print $2; exit }' "$WORK/drain.tsv")"
    d="$(awk -F '\t' -v w="$w" '$1 == w { print $5; exit }' "$WORK/drain.tsv")"
    drain_worker "$w" "$g" "$WORK/drain.entries" "$d:$g"
  done <"$WORK/drain.workers"
}

# drain_stop WORKER WHY: a worker that will not serve again stopped (reported `detached` for each of
# its builds in the file, or BUILD), so the start loop starts it again. False when the stop failed.
drain_stop() {
  local w="$1" k
  if ! systemctl stop "sbx-worker@$w.service"; then
    error "stop sbx-worker@$w.service failed: it may still refuse every exec ($2); tried again next run"
    return 1
  fi
  STOPPED=$((STOPPED + 1))
  for ((k = 0; k < ${#DL_B[@]}; k++)); do worker_report "${DL_B[$k]}" detached "$2"; done
  say "$(jq -cn --arg w "$w" --arg y "$2" '{agent: "stopped", worker: $w, why: $y}')"
}

# drain_undo: each drain file whose worker the answer no longer lists in `drain` (see above).
drain_undo() {
  local f w out rc
  : >"$WORK/drain.undone"
  for f in "$SBX_SRV"/drain/*; do
    w="${f##*/}"
    [[ -f "$f" && "$w" =~ $WORKER_RE ]] || continue
    ! grep -qxF -- "$w" "$WORK/drain.workers" || continue
    gate_closed "$w" && continue
    dload "$w" || true
    printf '%s\n' "$w" >>"$WORK/drain.undone"
    if systemctl is-active --quiet "sbx-worker@$w.service"; then
      rc=0
      out="$(drain_ctl "$w" DELETE)" || rc=$?
      # A fencing worker is left to its fence's exit, the file kept for a later run (#1471).
      ((rc == 0)) && jq -e '.state == "fencing"' >/dev/null 2>&1 <<<"$out" && continue
      if ! { ((rc == 22)) || { ((rc == 0)) && jq -e '.undone == true' >/dev/null 2>&1 <<<"$out"; }; }; then
        drain_stop "$w" 'drain undone: the worker had closed' || continue
      fi
    fi
    rm -f -- "$f"
    say "{\"agent\":\"undrained\",\"worker\":\"$w\"}"
  done
}

# drain_sweep WANTED_JSON: once per run, on a shared host, DELETE /drain to each running shared `run`
# worker with no drain file (see above). Reads $WORK/run.tsv. A worker the answer lists in `preempt`
# is left to preemption: a drain-if-idle mark from an earlier ask whose stop failed also answers
# {"undone":false}, and is no drain to undo (it undoes itself). It is swept at a later activation of
# the run, once no `preempt` lists it. A worker answering {"undone":false,"state":"fencing"} is left
# to its fence's exit (#1471): its fence's closed pool is no drain, and a stop mid-fence skips it.
drain_sweep() {
  local w b out rc skipped=''
  [[ -z "$DRAIN_SWEPT" && -n "${SBX_SHARED:-}" ]] || return 0
  jq -r 'if (.preempt | type) == "array" then .preempt[] | .worker | strings else empty end' <<<"$1" 2>/dev/null >"$WORK/preempt.asked" || : >"$WORK/preempt.asked"
  while IFS=$'\t' read -r w b; do
    [[ "$w" =~ $WORKER_RE && ! -e "$SBX_SRV/drain/$w" ]] || continue
    if grep -qxF -- "$w" "$WORK/drain.workers" "$WORK/drain.undone" "$WORK/migrate.workers"; then continue; fi
    shared_worker "$w" && ! gate_closed "$w" && systemctl is-active --quiet "sbx-worker@$w.service" || continue
    if grep -qxF -- "$w" "$WORK/preempt.asked"; then skipped=1; continue; fi
    rc=0
    out="$(drain_ctl "$w" DELETE)" || rc=$?
    ((rc == 0)) && jq -e '.undone == false and .state != "fencing"' >/dev/null 2>&1 <<<"$out" || continue
    DL_B=("$b")
    drain_stop "$w" 'drain undone: a drain with no drain file' || true
  done <"$WORK/run.tsv"
  [[ -n "$skipped" ]] || DRAIN_SWEPT=1
}

# The migration (host failover plan 5, D8, D10, D12; the agent contract of its Task 8): the wanted
# answer's `migrate` lists at most one entry per host, {worker (the old, declared one), toWorker
# (the store build's worker it moves to), toBuild, ownerEpoch, graceSeconds, since, attempt, state,
# undo, keys?, outcome?}. The cheap steps run in activation() (either unit), the file moves in the
# --once unit's migration step (migration(), after activation, under $SBX_SRV/.migrate.lock, so a
# --wanted-only run never waits on a copy), both under that lock (flock -n: held, skipped).
#   - state draining: the old worker is drained over its control socket (POST /drain, no shared
#     check: its workspaces are on this host's own root), every run until it answers drained, then
#     stopped, disabled (`systemctl disable`: no boot starts it again) and its stop checked as the
#     maintenance drain's (drain_attest); only then `migrate_drained`. A worker answering /drain with
#     an HTTP error (404: older than plan 4c) is `migrate_failed worker_too_old`, its unit untouched.
#     Then, in --once: its stop checked again (inactive, no process in its cgroups, the same
#     InvocationID as at the stop: nothing ran it since), the prechecks (mig_prechecks: no_root,
#     vmm_differs, idle_shorter, image_too_large), the shared root's gate open, the keys
#     (migrate-workspaces.sh --list of its root) kept in $SBX_SRV/migrate/<old id>.keys, and the move
#     into the target's root (SH_WORKSPACE_ROOT of each env file), journaled in $SBX_SRV/migrate/<old
#     id>, within SBX_AGENT_MIGRATE_BUDGET_S and the unit's own bound (mig_budget); the rest the next
#     run. Moved: `migrated {keys, openLeases}`, openLeases the moved state files with a lease open.
#     The target is never restarted for them (final review I1: it may serve other sandboxes, sent to
#     it before the flip): its worker ends such a record at the key's first Exec, worker_restart, as
#     its start would (remote-worker vmpool endOpenLease).
#   - the answer to `migrated`: 200 (or 503: sent again) keeps the files; 409 migration_refused stale,
#     host_silent, not_open or superseded moves them back. Once sent, `migrated` is sent again until
#     answered, whether the entry is still listed or not: the agent never rolls back for an entry
#     that left after it was sent.
#   - a failure before `migrated` (a precheck, a stop that is not clean, a move that failed) and an
#     entry that leaves before it (a cancel, a failed migration): the moved keys back (--back), then
#     the old unit enabled and started (undrained, if it never stopped), then `migrate_failed`.
#   - state undoing (undo, keys): the target's worker drained as the maintenance drain does (behind
#     the gate, its stop checked), `migrate_drained {undo}`; in --once both units' stops checked,
#     exactly those keys moved back, `migrated {undo}`; on its 200 the old unit enabled and started.
#     The target stays out of the start loop until then (and while an undo ended early is rolled
#     forward), so no worker writes a key on the way. Each step that could drain the target or move
#     a key out of its root first reads the entry's toOwner (mig_owned): another host's, or another
#     epoch, and nothing moves: `migrate_failed {undo} stale` (the roll-forward follows); not known,
#     it waits (final review I3).
#   - state done or undone: `migrate_ack` (an undone one's old unit started first); state done with
#     outcome undo_ended: the keys put back into the target's root (the old unit kept stopped), then
#     `migrate_ack`. The ack clears this host's files for it.
#   - $SBX_SRV/migrate/<old id>.state (0600, one tab-separated line, written before each step):
#     attempt, undo (0/1), phase ('' none, asked, stopped, moving, moved, sent, migrated, back, fwd,
#     fwd_done, undone_ok or failed:<reason>), the target's worker, the drain's NRestarts and
#     InvocationID, migrate_drained taken (0/1), the draining line last said, the open leases moved,
#     restarted (0/1: unused since the final review's I1, kept for the files of an earlier agent),
#     migrate_failed taken (0/1), the 400s to migrated so far, and the reason a
#     rollback gives.
#   - an entry of a newer attempt (`superseded`, or listed with another attempt) is taken over
#     (mig_adopt): its own flow from the start, the keys file and the journal kept (a re-list merges
#     with the keys file), unless its target differs while files may be in the old one's root (moved
#     back first). `superseded` with no entry listed (the newer attempt failed too): moved back.
#   A worker a migration names (the old one, and an undo's target) is in neither the start loop,
#   preemption, the lost-drain sweep nor a reinstall ($WORK/migrate.workers).
M_ATT='' M_UNDO=0 M_PHASE='' M_TO='' M_NR='' M_INV='' M_DRAINED=0 M_SAID='' M_OPEN=0 M_RST=0 M_TOLD=0 M_TRIES=0 M_WHY=''
E_TO='' E_ATT='' E_STATE='' E_UNDO=0 E_GRACE=0 E_OUTCOME='' E_KEYS='' E_EPOCH='' E_OHOST='' E_OEPOCH='' MCODE='' MREASON=''
KEY_RE='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' # the worker's checkKey rule (migrate-workspaces.sh's)
ONCE_TIMEOUT_S=7200 MIGRATE_MARGIN_S=300 # sbx-host-agent.service's TimeoutStartSec=2h, kept in step by hand
# An undo's move out of the target's root and an undo's roll-forward start no key after this long a
# run (the script's --budget: it finishes the key it began, and moves one at least), so each --once run
# reads the wanted state, and the target's toOwner, again between keys (final re-review R1). The
# timeout kill is never this budget: it is what is left of the unit's bound (mig_script).
MIGRATE_UNDO_BUDGET_S=60 MIG_CAP=''
MIG_BAD_MAX=5 # the 400s to `migrated` before the attempt ends

env_val() { (grep -E "^$1=" "$2" 2>/dev/null || true) | tail -n 1 | cut -d= -f2-; }
mig_dir() { printf '%s/migrate' "$SBX_SRV"; }

# mig_entries WANTED_JSON: the answer's `migrate` into $WORK/migrate.tsv (worker, toWorker, attempt,
# state, undo, graceSeconds, outcome, keys comma-joined, ownerEpoch, and an undo's toOwner host and
# epoch; `-` for none, toOwner `-` when the record is null and `?` when the answer has none), a
# malformed one an error line.
mig_entries() {
  local w t a s u g o k e oh oe bad
  : >"$WORK/migrate.tsv"
  jq -r 'if (.migrate | type) == "array" then .migrate[]
      | if (.worker | type) == "string" and (.toWorker | type) == "string" and (.attempt | type) == "number"
          and (.state | type) == "string" and (.graceSeconds | type) == "number" and (.ownerEpoch | type) == "number"
        then [.worker, .toWorker, (.attempt | tostring), .state, (if .undo == true then "1" else "0" end),
          (.graceSeconds | tostring), (.outcome // "-" | tostring),
          ((.keys // []) | map(strings) | if length == 0 then "-" else join(",") end), (.ownerEpoch | tostring),
          (if has("toOwner") | not then "?" elif .toOwner == null then "-" else (.toOwner.host | tostring) end),
          (if has("toOwner") | not then "?" elif .toOwner == null then "-" else (.toOwner.epoch | tostring) end)]
        else ["-", "-", "-", "-", "-", "-", "-", "-", "-", "-", "-"] end | @tsv
    else empty end' <<<"$1" 2>/dev/null >"$WORK/migrate.all" || : >"$WORK/migrate.all"
  while IFS=$'\t' read -r w t a s u g o k e oh oe; do
    bad=''
    [[ "$w" =~ $WORKER_RE && "$t" =~ $WORKER_RE && "$w" != "$t" && "$a" =~ ^[1-9][0-9]{0,14}$ && "$g" =~ ^(0|[1-9][0-9]{0,3})$ ]] || bad=1
    [[ "$e" =~ ^(0|[1-9][0-9]{0,14})$ ]] || bad=1
    [[ "$oh" == '?' && "$oe" == '?' || "$oh" == - && "$oe" == - || "$oh" =~ ^[a-z0-9][a-z0-9.-]{0,62}$ && "$oe" =~ ^(0|[1-9][0-9]{0,14})$ ]] || bad=1
    case "$s" in draining | moved | undoing | done | undone) ;; *) bad=1 ;; esac
    [[ -n "$bad" ]] || ((g <= 3600)) || bad=1
    if [[ -z "$bad" && "$k" != - ]]; then
      local x
      for x in ${k//,/ }; do [[ "$x" =~ $KEY_RE ]] || bad=1; done
    fi
    if [[ -n "$bad" ]]; then
      error 'a migrate entry is malformed: worker, toWorker, a whole attempt, a known state, graceSeconds 0-3600, workspace keys, a whole ownerEpoch and toOwner {host, epoch} or null'
      continue
    fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$w" "$t" "$a" "$s" "$u" "$g" "$o" "$k" "$e" "$oh" "$oe" >>"$WORK/migrate.tsv"
  done <"$WORK/migrate.all"
}
# e_get WORKER: its entry into E_*; false when the answer lists none.
e_get() {
  local w t a s u g o k e oh oe
  E_TO='' E_ATT='' E_STATE='' E_UNDO=0 E_GRACE=0 E_OUTCOME='' E_KEYS='' E_EPOCH='' E_OHOST='' E_OEPOCH=''
  while IFS=$'\t' read -r w t a s u g o k e oh oe; do
    [[ "$w" == "$1" ]] || continue
    E_TO="$t" E_ATT="$a" E_STATE="$s" E_UNDO="$u" E_GRACE="$g" E_OUTCOME="${o#-}" E_KEYS="${k#-}"
    E_EPOCH="$e" E_OHOST="$oh" E_OEPOCH="$oe"
    return 0
  done <"$WORK/migrate.tsv"
  return 1
}
# mig_owned: whether the undo's target (E_*) is this host's at the epoch the undo began with: its
# ownership record, as the answer read it (toOwner), names this host at ownerEpoch (0); another
# host or epoch, or no record (1: a crash takeover moved it, and that host's worker serves the
# root); not known (2: the answer has no toOwner, the records unreadable). Keys leave the target's
# root only on 0 (final review I3).
mig_owned() {
  [[ "$E_OHOST" != '?' ]] || return 2
  [[ "$E_OHOST" == "$SBX_HOST_ID" && "$E_OEPOCH" == "$E_EPOCH" ]] || return 1
}
# mig_not_owned WORKER: the undo ends here, `migrate_failed {undo} stale`, its keys left forward,
# where the records point (the control plane then lists it undo_ended, rolled forward); or, not
# known, it waits. True when it did either.
mig_not_owned() {
  local rc=0
  mig_owned || rc=$?
  case "$rc" in
  0) return 1 ;;
  2) mig_said migrate_waiting "$1" "the target's ownership record is not known: no key leaves its root"; return 0 ;;
  esac
  error "undo of $1: the target's ownership record names ${E_OHOST/#-/no host} at epoch ${E_OEPOCH/#-/none}, not this host at $E_EPOCH: no key leaves its root, the undo ends"
  mig_fail "$1" stale 0
  return 0
}
# mig_workers: every old worker the answer or this host's state files name, one a line.
mig_workers() {
  local f w
  {
    cut -f1 "$WORK/migrate.tsv"
    for f in "$(mig_dir)"/*.state; do
      [[ -f "$f" ]] || continue
      w="${f##*/}"; w="${w%.state}"
      [[ ! "$w" =~ $WORKER_RE ]] || printf '%s\n' "$w"
    done
  } | awk '!seen[$0]++'
}

# mload WORKER: its state file into M_*; false (M_* empty) when it has none or it is malformed.
mload() {
  local f a u p t n i d s o r k q y
  f="$(mig_dir)/$1.state"
  M_ATT='' M_UNDO=0 M_PHASE='' M_TO='' M_NR='' M_INV='' M_DRAINED=0 M_SAID='' M_OPEN=0 M_RST=0 M_TOLD=0 M_TRIES=0 M_WHY=''
  [[ -f "$f" ]] || return 1
  IFS=$'\t' read -r a u p t n i d s o r k q y <"$f" || true
  if ! [[ "$a" =~ ^[1-9][0-9]{0,14}$ && "$t" =~ $WORKER_RE && "$u" =~ ^[01]$ ]]; then
    error "the migration state $f is malformed: ignored"
    return 1
  fi
  M_ATT="$a" M_UNDO="$u" M_PHASE="${p#-}" M_TO="$t" M_NR="${n#-}" M_INV="${i#-}" M_DRAINED="${d:-0}" M_SAID="${s#-}"
  M_OPEN="${o:-0}" M_RST="${r:-0}" M_TOLD="${k:-0}" M_TRIES="${q:-0}" M_WHY="${y#-}"
  [[ "$M_TRIES" =~ ^[0-9]{1,3}$ ]] || M_TRIES=0
}
# msave WORKER: M_* into its state file (0600, replaced whole); false when it cannot be written.
msave() {
  local f
  f="$(mig_dir)/$1.state"
  { [[ -d "$(mig_dir)" ]] || mkdir -m 0700 "$(mig_dir)"; } || return 1
  (umask 077 && printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$M_ATT" "$M_UNDO" "${M_PHASE:--}" "$M_TO" "${M_NR:--}" \
    "${M_INV:--}" "$M_DRAINED" "${M_SAID:--}" "$M_OPEN" "$M_RST" "$M_TOLD" "$M_TRIES" "${M_WHY:--}" >"$f.tmp") && mv -f -- "$f.tmp" "$f"
}
msave_or_say() { msave "$1" || error "the migration state of worker $1 could not be written"; }
# mclear WORKER: its state, keys and journal gone (the migration's outcome acknowledged, or rolled back).
mclear() { rm -f -- "$(mig_dir)/$1.state" "$(mig_dir)/$1.keys" "$(mig_dir)/$1"; }
m_new() { M_ATT="$E_ATT" M_UNDO="$E_UNDO" M_PHASE='' M_TO="$E_TO" M_NR='' M_INV='' M_DRAINED=0 M_SAID='' M_OPEN=0 M_RST=0 M_TOLD=0 M_TRIES=0 M_WHY=''; }
# mig_adopt WORKER: the answer's newer attempt (E_*) taken over (Task 9 review M1): its own flow from
# the start, the keys file and the journal kept, so keys an older attempt moved are found where they
# are; saved at once, so no stale phase outlives the take-over.
mig_adopt() {
  m_new
  msave "$1" || error "the migration state of worker $1 could not be written"
  mig_said migrate_adopted "$1" "attempt $E_ATT ($E_STATE)"
}

# mig_report WORKER EVENT EXTRA_JSON: one report of the local attempt, POST .../workers/report; MCODE its
# HTTP status (000: no answer), MREASON a 409 migration_refused's reason.
mig_report() {
  jq -cn --arg w "$1" --arg e "$2" --argjson a "$M_ATT" --argjson x "$3" '{event: $e, worker: $w, attempt: $a} + $x' >"$WORK/mig-report.json"
  MCODE="$(api_status POST "/v1/hosts/$SBX_HOST_ID/workers/report" "$WORK/mig-report.json" "$WORK/mig-answer.json")"
  MREASON=''
  [[ "$MCODE" != 409 ]] || MREASON="$(jq -r 'select(.error == "migration_refused") | .reason | strings' "$WORK/mig-answer.json" 2>/dev/null)" || MREASON=''
}
mig_undo_json() { if ((M_UNDO)); then printf '{"undo":true}'; else printf '{}'; fi; }
mig_said() { say "$(jq -cn --arg a "$1" --arg w "$2" --arg y "${3:-}" '{agent: $a, worker: $w} + (if $y == "" then {} else {why: $y} end)')"; }

# mig_stopped WORKER: its unit inactive (or failed) with no process left in its cgroups; and, given
# INV, still the invocation that was stopped (nothing ran it since). WHY says what is not.
mig_stopped() {
  unit_props "sbx-worker@$1.service"
  WHY=''
  if [[ "$U_ACTIVE" != inactive && "$U_ACTIVE" != failed ]]; then WHY="unit_failed: ${U_ACTIVE:-unknown}"
  elif [[ -n "${2:-}" && -n "$U_INV" && "$U_INV" != "$2" ]]; then WHY='unit_failed: restarted'
  elif cgroup_left "$1"; then WHY=cgroup_left
  fi
  [[ -z "$WHY" ]]
}
# mig_stop WORKER: stopped (if it runs) and checked stopped; false, with an error line, otherwise.
mig_stop() {
  if systemctl is-active --quiet "sbx-worker@$1.service"; then
    systemctl stop "sbx-worker@$1.service" || { error "stop sbx-worker@$1.service failed: no file moves while it may run; tried again next run"; return 1; }
    STOPPED=$((STOPPED + 1))
  fi
  mig_stopped "$1" || { error "worker $1 is not stopped ($WHY): no file moves while it may run; tried again next run"; return 1; }
}

# mig_restore_old WORKER: the old worker serves again: enabled, and started, or (still running,
# drained or asked to) undrained, as drain_undo does: DELETE /drain, and stopped and started again
# when that does not undo it.
mig_restore_old() {
  local w="$1" unit="sbx-worker@$1.service" out rc
  systemctl enable "$unit" || error "enable $unit failed: it does not start at boot until enabled again"
  if systemctl is-active --quiet "$unit"; then
    rc=0
    out="$(drain_ctl "$w" DELETE)" || rc=$?
    # Restarted only when it says its close has begun (draining or drained, which DELETE cannot
    # undo); a running worker that undid the drain, never had one, or did not answer is left alone.
    if ((rc == 0)) && jq -e '.undone == false and (.state == "draining" or .state == "drained")' >/dev/null 2>&1 <<<"$out"; then
      systemctl stop "$unit" && systemctl start "$unit" || error "restart of $unit failed: it may refuse every exec; started again next run"
    fi
  else
    if systemctl start "$unit"; then STARTED=$((STARTED + 1)); else error "start $unit failed"; fi
  fi
  mig_said restored "$w"
}

# mig_has_files WORKER: an earlier attempt may have moved keys: its keys file or its journal is here
# (one taken over keeps both, mig_adopt). Then the attempt never ends by restoring the old worker:
# the keys go back first (mig_back), whatever its own phase says (final review C1).
mig_has_files() { [[ -e "$(mig_dir)/$1.keys" || -e "$(mig_dir)/$1" ]]; }
# mig_to_back WORKER REASON: the rollback marked for migration() (--once), which moves the keys back
# and only then restores the old worker and sends `migrate_failed` (mig_back).
mig_to_back() {
  M_UNDO=0 M_WHY="$2" M_PHASE=back
  msave_or_say "$1"
  mig_said migrate_rolling_back "$1" "$2: keys an earlier attempt moved go back first"
}

# mig_fail WORKER REASON RESTORE: the attempt ends before any file moved: `migrate_failed` (sent
# again while the entry lists it), said once; with RESTORE 1 the old worker serves again first. With
# RESTORE 1 and an earlier attempt's files here, the keys go back first (mig_to_back).
mig_fail() {
  if ((${3:-0} == 1)) && mig_has_files "$1"; then mig_to_back "$1" "$2"; return 0; fi
  M_PHASE="failed:$2"
  msave_or_say "$1"
  ((${3:-0} == 0)) || mig_restore_old "$1"
  mig_tell_failed "$1"
  mig_said migrate_failed "$1" "$2"
}
mig_tell_failed() {
  mig_report "$1" migrate_failed "$(jq -cn --arg r "${M_PHASE#failed:}" --argjson u "$M_UNDO" '{reason: $r} + (if $u == 1 then {undo: true} else {} end)')"
  if [[ "$MCODE" == 200 || "$MCODE" == 409 ]]; then
    M_TOLD=1; msave_or_say "$1"
    printf '%s\n' "$1" >>"$WORK/migrate.told"
  else
    error "migrate_failed for worker $1 was not taken (HTTP $MCODE): sent again next run"
  fi
}

# mig_drain WORKER ROLE: one step of the drain of the old worker (ROLE old: unshared, no gate, disabled
# once stopped) or of an undo's target (ROLE target: behind the gate, as the maintenance drain), from
# M_PHASE '' or asked; at a clean stop M_PHASE is stopped and `migrate_drained` reported.
mig_drain() {
  local u="$1" role="$2" unit="sbx-worker@$1.service" out rc st said
  if [[ "$role" == target ]] && gate_holds "$u"; then return 0; fi
  unit_props "$unit"
  if [[ "$M_PHASE" == asked ]]; then
    if [[ "$U_NR" != "$M_NR" ]] || [[ -n "$M_INV" && -n "$U_INV" && "$U_INV" != "$M_INV" ]]; then
      mig_fail "$M_KEYW" 'unit_failed: restarted' "$([[ "$role" == old ]] && echo 1 || echo 0)"; return 0
    fi
    case "$U_ACTIVE" in
    active) ;;
    inactive | failed) mig_idle "$u" "$role"; return 0 ;;
    *) return 0 ;;
    esac
  else
    case "$U_ACTIVE" in
    active)
      M_PHASE=asked M_NR="$U_NR" M_INV="$U_INV" M_SAID=''
      msave "$M_KEYW" || { error "the migration state of worker $M_KEYW could not be written: $u not asked to drain"; return 0; }
      ;;
    inactive | failed) mig_idle "$u" "$role"; return 0 ;;
    *) return 0 ;;
    esac
  fi
  rc=0
  out="$(drain_ctl "$u" POST "$E_GRACE")" || rc=$?
  if ((rc == 22)); then
    # An older worker has no /drain: it never drained, so it is left as it is (unless an earlier
    # attempt's keys are to go back first).
    if [[ "$role" == old ]] && mig_has_files "$M_KEYW"; then mig_to_back "$M_KEYW" worker_too_old; return 0; fi
    M_PHASE=failed:worker_too_old; msave_or_say "$M_KEYW"; mig_tell_failed "$M_KEYW"; mig_said migrate_failed "$M_KEYW" worker_too_old
    return 0
  fi
  st="$(jq -r 'select(type == "object") | .state | strings' <<<"$out" 2>/dev/null)" || st=''
  if ((rc != 0)) || [[ "$st" != draining && "$st" != drained ]]; then mig_fail "$M_KEYW" no_answer "$([[ "$role" == old ]] && echo 1 || echo 0)"; return 0; fi
  if [[ "$st" == draining ]]; then
    said="draining:$(jq -r '"\(.inFlight):\(.leaseVMs)"' <<<"$out" 2>/dev/null)" || said=draining
    if [[ "$M_SAID" != "$said" ]]; then
      say "$(jq -c --arg w "$u" '{agent: "draining", worker: $w, inFlight, leaseVMs, why: "migration"}' <<<"$out")"
      M_SAID="$said"
    fi
    msave_or_say "$M_KEYW"
    return 0
  fi
  if ! systemctl stop "$unit"; then mig_fail "$M_KEYW" 'unit_failed: stop failed' "$([[ "$role" == old ]] && echo 1 || echo 0)"; return 0; fi
  STOPPED=$((STOPPED + 1))
  say "{\"agent\":\"stopped\",\"worker\":\"$u\",\"was\":\"drained\",\"why\":\"migration\"}"
  mig_stopped_now "$u" "$role"
}
# mig_idle WORKER ROLE: its unit not running at the drain: a clean last exit (success/0, or for a
# shared target a cut since it) and empty cgroups is a stop; anything else fails the attempt.
mig_idle() {
  local u="$1" role="$2"
  if cgroup_left "$u"; then mig_fail "$M_KEYW" cgroup_left "$([[ "$role" == old ]] && echo 1 || echo 0)"; return 0; fi
  if [[ "$role" == target ]]; then gate_fresh "$u" || return 0; fi
  if [[ "$U_RESULT" == success && "$U_STATUS" == 0 ]] || { [[ "$role" == target ]] && cut_since_exit "sbx-worker@$u.service"; }; then
    M_NR="$U_NR" M_INV="$U_INV"
    mig_stopped_now "$u" "$role"
    return 0
  fi
  mig_fail "$M_KEYW" "unit_failed: ${U_RESULT:-unknown}/${U_STATUS:-unknown}" "$([[ "$role" == old ]] && echo 1 || echo 0)"
}
# mig_stopped_now WORKER ROLE: the stop just made (or found) checked as the drain's (drain_attest:
# inactive, success/0, the NRestarts and InvocationID asked, empty cgroups); the old one disabled
# first; then stopped and `migrate_drained`.
mig_stopped_now() {
  local u="$1" role="$2"
  if [[ "$role" == old ]] && ! systemctl disable "sbx-worker@$u.service"; then
    mig_fail "$M_KEYW" 'unit_failed: disable failed' 1; return 0
  fi
  D_NR="$M_NR" D_INV="$M_INV"
  if ! drain_attest "$u"; then mig_fail "$M_KEYW" "$WHY" "$([[ "$role" == old ]] && echo 1 || echo 0)"; return 0; fi
  M_INV="$U_INV" M_PHASE=stopped
  msave "$M_KEYW" || { error "the migration state of worker $M_KEYW could not be written: its move waits"; return 0; }
  mig_said migrate_stopped "$u"
  mig_drained
}
mig_drained() {
  ((M_DRAINED == 0)) || return 0
  mig_report "$M_KEYW" migrate_drained "$(mig_undo_json)"
  if [[ "$MCODE" == 200 ]]; then M_DRAINED=1; msave_or_say "$M_KEYW"; else error "migrate_drained for worker $M_KEYW was not taken (HTTP $MCODE): sent again next run"; fi
}

# mig_ack WORKER: `migrate_ack` of the entry's outcome; taken, this host's files for it go.
mig_ack() {
  M_ATT="$E_ATT" M_UNDO="$E_UNDO"
  mig_report "$1" migrate_ack "$(mig_undo_json)"
  if [[ "$MCODE" == 200 ]]; then
    mclear "$1"
    printf '%s\n' "$1" >>"$WORK/migrate.acked"
    mig_said migrate_acked "$1" "$E_STATE${E_OUTCOME:+ $E_OUTCOME}"
  else
    error "migrate_ack for worker $1 was not taken (HTTP $MCODE): sent again next run"
  fi
}

# mig_activation WANTED_JSON: the cheap steps of each migration (see above), in activation() after the
# stops; then $WORK/migrate.workers, the workers the other steps leave alone.
mig_activation() {
  local w
  mig_entries "$1"
  : >"$WORK/migrate.workers"; : >"$WORK/migrate.acked"
  exec 6>"$SBX_SRV/.migrate.lock"
  if flock -n 6; then
    while IFS= read -r w; do mig_apply "$w"; done < <(mig_workers)
  elif [[ -s "$WORK/migrate.tsv" ]] || compgen -G "$(mig_dir)/*.state" >/dev/null; then
    say '{"agent":"skipped","why":"a migration step holds the migration lock: its drain and acknowledgements wait for the next run"}'
  fi
  exec 6>&-
  while IFS= read -r w; do
    printf '%s\n' "$w" >>"$WORK/migrate.workers"
    # Acknowledged this run: its outcome is final, and an undo's target is free to start.
    if grep -qxF -- "$w" "$WORK/migrate.acked"; then continue; fi
    if e_get "$w" && { [[ "$E_STATE" == undoing ]] || [[ "$E_STATE" == "done" && "$E_OUTCOME" == undo_ended ]]; }; then
      printf '%s\n' "$E_TO" >>"$WORK/migrate.workers"
    elif mload "$w" 2>/dev/null && ((M_UNDO == 1)) && [[ "$M_PHASE" != undone_ok ]]; then
      printf '%s\n' "$M_TO" >>"$WORK/migrate.workers"
    fi
  done < <(mig_workers)
}

# mig_told_here WORKER: its migrate_failed was taken in this run already (the --once run's early
# file step), so the activation after it sends it no second time.
mig_told_here() { grep -qxF -- "$1" "$WORK/migrate.told" 2>/dev/null; }
# mig_told_or_clear WORKER: a failed attempt's files go once its migrate_failed was taken; sent again
# until it is (review S3).
mig_told_or_clear() {
  ((M_TOLD == 1)) || mig_tell_failed "$1"
  ((M_TOLD == 0)) || mclear "$1"
}

# mig_apply WORKER: one old worker's cheap step this run.
mig_apply() {
  local w="$1" has=0
  M_KEYW="$w"
  mload "$w" && has=1
  if ! e_get "$w"; then
    # Its entry left: before any file moved, the old worker serves again; the rest is migration()'s.
    ((has)) || return 0
    if ((M_UNDO == 0)); then
      case "$M_PHASE" in
      '' | asked | stopped)
        # Nothing this attempt moved; an earlier one's keys (taken over) go back first.
        if mig_has_files "$w"; then mig_to_back "$w" entry_left
        else mig_restore_old "$w"; mclear "$w"; mig_said migrate_rolled_back "$w" entry_left; fi ;;
      failed:*) mig_told_or_clear "$w" ;;
      esac
    else
      case "$M_PHASE" in
      '' | asked | stopped | undone_ok | fwd_done) mclear "$w" ;;
      failed:*) mig_told_or_clear "$w" ;;
      esac
    fi
    return 0
  fi
  case "$E_STATE" in
  draining)
    ((E_UNDO == 0)) || return 0
    if ((has)) && [[ "$M_ATT" != "$E_ATT" || "$M_UNDO" != 0 ]]; then
      # Another attempt's: taken over; one that may have left files in another target's root is
      # migration()'s to move back first.
      if [[ "$M_TO" != "$E_TO" ]]; then
        case "$M_PHASE" in moving | moved | sent | back | fwd) return 0 ;; esac
      fi
      mig_adopt "$w"; has=1
    fi
    ((has)) || { m_new; M_UNDO=0; }
    case "$M_PHASE" in
    '' | asked) mig_drain "$w" old ;;
    stopped) mig_drained ;;
    failed:*) mig_told_here "$w" || mig_tell_failed "$w" ;;
    esac ;;
  undoing)
    ((E_UNDO == 1)) || return 0
    if ((has)) && [[ "$M_ATT" != "$E_ATT" || "$M_UNDO" != 1 ]]; then
      if [[ "$M_TO" != "$E_TO" ]]; then
        case "$M_PHASE" in moving | moved | sent | back | fwd) return 0 ;; esac
      fi
      mig_adopt "$w"; has=1
    fi
    ((has)) || m_new
    case "$M_PHASE" in
    '' | asked) mig_not_owned "$w" || mig_drain "$E_TO" target ;;
    stopped) mig_drained ;;
    failed:*) mig_told_here "$w" || mig_tell_failed "$w" ;;
    esac ;;
  done)
    if [[ "$E_OUTCOME" == undo_ended ]]; then
      # Rolled forward (migration()) before the ack, so the target's keys are all back first.
      ((has)) && [[ "$M_ATT" == "$E_ATT" && "$M_PHASE" == fwd_done ]] && mig_ack "$w"
      return 0
    fi
    ((E_UNDO == 0)) || return 0
    # The records follow the files: they stay where they are; the old unit stays stopped and disabled.
    mig_ack "$w" ;;
  undone)
    # The old worker serves its keys again (started on the undo's 200; again here if that was lost).
    systemctl is-active --quiet "sbx-worker@$w.service" || mig_restore_old "$w"
    mig_ack "$w" ;;
  esac
}

# mig_budget: the seconds the move may take this run: SBX_AGENT_MIGRATE_BUDGET_S, within what is left
# of the --once unit's own bound (ONCE_TIMEOUT_S, less MIGRATE_MARGIN_S for the report); 0 or less, none.
mig_budget() {
  local left=$((ONCE_TIMEOUT_S - MIGRATE_MARGIN_S - SECONDS)) b="$SBX_AGENT_MIGRATE_BUDGET_S"
  [[ -z "$MIG_CAP" ]] || ((b <= MIG_CAP)) || b="$MIG_CAP"
  if ((left < b)); then printf '%d' "$left"; else printf '%d' "$b"; fi
}
# mig_script_undo ARGS...: mig_script for an undo's moves (--back, the roll-forward), within
# MIGRATE_UNDO_BUDGET_S.
mig_script_undo() {
  local rc=0
  MIG_CAP="$MIGRATE_UNDO_BUDGET_S"
  mig_script "$@" || rc=$?
  MIG_CAP=''
  return "$rc"
}
# mig_script ARGS...: migrate-workspaces.sh with the gate's state directory, under timeout when the
# host has it. --budget (mig_budget) stops the script between keys only; the kill comes at what is
# left of the unit's own bound, never at the budget, since a key's copy killed mid-way starts again
# from the beginning on the next run (its journal says `copying`): a kill at the budget would stop a
# key longer than one budget at the same point on every run (PR #1457 review). Its exit status is the
# script's (124 or 137: stopped at the bound, a resume).
mig_script() {
  local b left pre=()
  b="$(mig_budget)" left=$((ONCE_TIMEOUT_S - MIGRATE_MARGIN_S - SECONDS))
  ! command -v timeout >/dev/null || pre=(timeout -k 30 "$((left + MIGRATE_MARGIN_S / 2))")
  SBX_SHARED_STATE="$SHARED_STATE_DIR" ${pre[@]+"${pre[@]}"} "$MIGRATE_SCRIPT" --budget "$b" "$@" </dev/null >"$WORK/mig-move.out" 2>&1
}
mig_script_why() { tail -n 1 "$WORK/mig-move.out" | sed -n 's/^migrate-workspaces.sh: \([a-z_]*\): .*/\1/p'; }

# mig_roots OLD TARGET: MF and MT, each worker's SH_WORKSPACE_ROOT (its env file's); false when
# either has none.
mig_roots() {
  MF="$(env_val SH_WORKSPACE_ROOT "$SBX_ENV_DIR/workers/$1.env")" MT="$(env_val SH_WORKSPACE_ROOT "$SBX_ENV_DIR/workers/$2.env")"
  [[ "$MF" =~ $PLAIN_PATH_RE && "$MT" =~ $PLAIN_PATH_RE && "$MF" != "$MT" ]]
}

# mig_prechecks OLD TARGET: before any file moves (D12); WHY is the reason and its words when one fails.
#   no_root: either env file or root missing; vmm_differs: SH_VMM (the unit's firecracker unless the
#   env file says) differs; idle_shorter: the target's SH_WORKSPACE_IDLE (whole hours) is shorter
#   than the old one's, or either cannot be read (its start sweep would reclaim moved workspaces the
#   old one kept); image_too_large, on Firecracker: the old SH_WORKSPACE_IMAGE_MB, or its largest
#   workspace.img, above the target snapshot's workspace drive (workspace_mb in its manifest, 2048
#   for one built before the field: CheckWorkspaceImage's rule).
mig_prechecks() {
  local o="$SBX_ENV_DIR/workers/$1.env" t="$SBX_ENV_DIR/workers/$2.env" ov tv oi ti omb drive m f s
  WHY=''
  if ! [[ -f "$o" && -f "$t" ]] || ! mig_roots "$1" "$2" || ! [[ -d "$MF" && -d "$MT" ]]; then
    WHY="no_root: the workspace roots of $1 (${MF:-none}) and $2 (${MT:-none}) must both exist"; return 1
  fi
  ov="$(env_val SH_VMM "$o")" tv="$(env_val SH_VMM "$t")"
  ov="${ov:-firecracker}" tv="${tv:-firecracker}"
  [[ "$ov" == "$tv" ]] || { WHY="vmm_differs: $1 runs $ov, $2 $tv"; return 1; }
  oi="$(env_val SH_WORKSPACE_IDLE "$o")" ti="$(env_val SH_WORKSPACE_IDLE "$t")"
  if ! [[ "$oi" =~ ^[1-9][0-9]{0,5}h$ && "$ti" =~ ^[1-9][0-9]{0,5}h$ ]] || ((${ti%h} < ${oi%h})); then
    WHY="idle_shorter: $2's SH_WORKSPACE_IDLE (${ti:-none}) is shorter than $1's (${oi:-none}), or unreadable"; return 1
  fi
  [[ "$ov" == firecracker ]] || return 0
  omb="$(env_val SH_WORKSPACE_IMAGE_MB "$o")"
  [[ "$omb" =~ ^[0-9]{1,9}$ ]] || omb=0
  for f in "$MF"/*/workspace.img; do
    [[ -f "$f" ]] || continue
    s="$(file_size "$f")"
    [[ "$s" =~ ^[0-9]+$ ]] || continue
    s=$(((s + 1048575) / 1048576))
    ((s <= omb)) || omb="$s"
  done
  m="$(env_val SH_SNAPSHOT_DIR "$t")/$(env_val SH_SNAPSHOT_IMAGE "$t")/manifest.json"
  if ! drive="$(jq -er '(.workspace_mb // 2048) | numbers | floor' "$m" 2>/dev/null)"; then
    WHY="image_too_large: the target's snapshot manifest $m cannot be read for its workspace drive"; return 1
  fi
  ((omb <= drive)) || { WHY="image_too_large: $1's workspace images are up to $omb MiB, above $2's snapshot drive of $drive MiB"; return 1; }
}

# mig_open_leases: how many moved keys' state files in the target's root have a lease open.
mig_open_leases() {
  local k n=0
  while IFS= read -r k; do
    [[ "$k" =~ $KEY_RE ]] || continue
    if jq -e '.open != null' "$MT/.lease-state/$k.json" >/dev/null 2>&1; then n=$((n + 1)); fi
  done <"$(mig_dir)/$M_KEYW.keys"
  printf '%d' "$n"
}
mig_keys_args() {
  local k
  MKEYS=()
  [[ -f "$(mig_dir)/$M_KEYW.keys" ]] || return 0
  while IFS= read -r k; do [[ ! "$k" =~ $KEY_RE ]] || MKEYS+=("$k"); done <"$(mig_dir)/$M_KEYW.keys"
}
mig_gate_ok() {
  [[ -n "${SBX_SHARED:-}" ]] || { error "worker $M_KEYW: a migration moves into a shared root, and SBX_SHARED is not set on this host"; return 1; }
  shared_status
  [[ "$SHARED_STATE" == ok ]] || { mig_said migrate_waiting "$M_KEYW" "the shared root's gate is not ok (${SHARED_STATE:-unknown})"; return 1; }
}

# mig_sweep_marks: the expired moved marks dropped (Task 9 review S1): each shared worker's root
# (SH_WORKSPACE_ROOT of an env file with SH_WORKSPACE_SHARED=1) loses every .moved-<key> older than
# MOVED_MARK_LIFE_S by its content (the time in seconds; its mtime when that is not a time). The
# worker refuses an Exec for a key while its mark is younger (MovedMarkLife, remote-worker vmpool
# moved.go) and drops old ones at its own start; this sweeps the roots of workers that run for good.
# --once only, with the shared root's gate ok (it reads the shared storage).
MOVED_MARK_LIFE_S=3720
mig_sweep_marks() {
  local env root m t now n=0
  [[ -n "${SBX_SHARED:-}" ]] || return 0
  shared_status
  [[ "$SHARED_STATE" == ok ]] || return 0
  now="$(date +%s)"
  for env in "$SBX_ENV_DIR"/workers/*.env; do
    [[ -f "$env" && "$(env_val SH_WORKSPACE_SHARED "$env")" == 1 ]] || continue
    root="$(env_val SH_WORKSPACE_ROOT "$env")"
    [[ "$root" =~ $PLAIN_PATH_RE && -d "$root" ]] || continue
    for m in "$root"/.moved-*; do
      [[ -f "$m" && "${m##*/.moved-}" =~ $KEY_RE ]] || continue
      t="$(head -c 32 "$m" 2>/dev/null | tr -d '[:space:]')" || t=''
      [[ "$t" =~ ^[1-9][0-9]{0,11}$ ]] || t="$(file_mtime "$m")"
      [[ "$t" =~ ^[0-9]+$ ]] && ((now - t >= MOVED_MARK_LIFE_S)) || continue
      rm -f -- "$m" && n=$((n + 1))
    done
  done
  ((n == 0)) || say "{\"agent\":\"moved_marks_dropped\",\"count\":$n}"
}

# migration: the --once step (see above), under the lock: before the builds when a migration is under
# way here, else after activation; before distribution either way.
migration() {
  local wanted='' w
  [[ ! -s "$WORK/wanted.json" ]] || wanted="$(<"$WORK/wanted.json")"
  if ! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$wanted"; then
    wanted="$(api GET "/v1/hosts/$SBX_HOST_ID/wanted")" || { error 'wanted state unreadable: the migration step skipped'; return 0; }
  fi
  mig_entries "$wanted"
  mig_sweep_marks
  [[ -s "$WORK/migrate.tsv" ]] || compgen -G "$(mig_dir)/*.state" >/dev/null || return 0
  [[ -x "$MIGRATE_SCRIPT" ]] || { error "no migrate-workspaces.sh at $MIGRATE_SCRIPT (SBX_MIGRATE_SCRIPT; install-host.sh --host-agent installs it): no workspace moves"; return 0; }
  exec 6>"$SBX_SRV/.migrate.lock"
  if ! flock -n 6; then
    say '{"agent":"skipped","why":"another run holds the migration lock: the move waits for the next poll"}'
    exec 6>&-
    return 0
  fi
  if (($(mig_budget) < 1)); then
    say '{"agent":"skipped","why":"this run has used its time: the move waits for the next poll"}'
  else
    while IFS= read -r w; do mig_move "$w"; done < <(mig_workers)
  fi
  exec 6>&-
}

# mig_move WORKER: one old worker's file step this run.
mig_move() {
  local w="$1" has=0 ent=0
  M_KEYW="$w"
  mload "$w" && has=1
  e_get "$w" && ent=1
  if ((has)); then
    case "$M_PHASE" in
    sent)
      # Its outcome listed: activation() acknowledges it. Otherwise sent again, whatever the answer lists.
      ((ent)) && [[ "$E_ATT" == "$M_ATT" && ("$E_STATE" == "done" || "$E_STATE" == undone) ]] && return 0
      mig_send "$w"; return 0 ;;
    back) mig_back "$w"; return 0 ;;
    fwd) mig_rollfwd "$w"; return 0 ;;
    esac
  fi
  if ((ent == 0)); then
    ((has)) || return 0
    case "$M_PHASE" in
    moving | moved)
      if ((M_UNDO == 0)); then M_WHY=entry_left M_PHASE=back; msave_or_say "$w"; mig_back "$w"
      else E_KEYS=''; M_PHASE=fwd; msave_or_say "$w"; mig_rollfwd "$w"; fi ;;
    esac
    return 0
  fi
  case "$E_STATE" in
  draining)
    ((has)) || return 0
    if [[ "$M_ATT" != "$E_ATT" || "$M_UNDO" != 0 ]]; then
      # Files of an attempt to another target: back first (the newer attempt starts from the old root).
      case "$M_PHASE" in
      moving | moved | sent | back | fwd)
        if [[ "$M_TO" != "$E_TO" ]]; then M_WHY=superseded M_PHASE=back; msave_or_say "$w"; mig_back "$w"; return 0; fi ;;
      esac
      mig_adopt "$w"
      return 0
    fi
    case "$M_PHASE" in stopped | moving | moved) mig_forward "$w" ;; esac ;;
  undoing)
    ((has)) && [[ "$M_ATT" == "$E_ATT" && "$M_UNDO" == 1 ]] || return 0
    case "$M_PHASE" in stopped | moving | moved) mig_undo_move "$w" ;; esac ;;
  moved)
    # Taken and being rewritten, with no state here (lost): `migrated` again, the records follow.
    if ((has == 0)) || [[ "$M_ATT" != "$E_ATT" ]]; then m_new; M_UNDO=0; fi
    [[ -f "$(mig_dir)/$w.keys" ]] || : >"$(mig_dir)/$w.keys"
    M_PHASE=sent; msave_or_say "$w"; mig_send "$w" ;;
  done)
    [[ "$E_OUTCOME" == undo_ended ]] || return 0
    if ((has == 0)) || [[ "$M_ATT" != "$E_ATT" ]]; then m_new; fi
    [[ "$M_PHASE" == fwd_done ]] && return 0
    M_PHASE=fwd; msave_or_say "$w"; mig_rollfwd "$w" ;;
  esac
}

# mig_forward WORKER: the move of a draining migration, from stopped, moving or moved.
mig_forward() {
  local w="$1" rc n
  # Nothing ran the old worker since its checked stop; then the prechecks; then the gate.
  if ! mig_stopped "$w" "$M_INV"; then mig_end "$w" "$WHY"; return 0; fi
  if [[ "$M_PHASE" != moved ]] && ! mig_prechecks "$w" "$M_TO"; then mig_end "$w" "${WHY%%:*}" "$WHY"; return 0; fi
  mig_roots "$w" "$M_TO" || { mig_end "$w" no_root; return 0; }
  if [[ "$M_PHASE" == stopped ]]; then
    mig_gate_ok || return 0
    { [[ -d "$(mig_dir)" ]] || mkdir -m 0700 "$(mig_dir)"; }
    # Merged with the keys an earlier attempt listed (and may have moved): never a shorter list.
    if ! { "$MIGRATE_SCRIPT" --list "$MF" 2>"$WORK/mig-move.out" && { cat "$(mig_dir)/$w.keys" 2>/dev/null || true; }; } | { grep -E "$KEY_RE" || true; } | sort -u >"$(mig_dir)/$w.keys.tmp" ||
      ! mv -f -- "$(mig_dir)/$w.keys.tmp" "$(mig_dir)/$w.keys"; then
      error "the keys of $MF could not be listed: $(tail -n 1 "$WORK/mig-move.out")"; return 0
    fi
    M_PHASE=moving
    msave "$w" || { error "the migration state of worker $w could not be written: nothing moved"; return 0; }
  fi
  if [[ "$M_PHASE" == moving ]]; then
    mig_gate_ok || return 0
    mig_keys_args
    rc=0
    mig_script --journal "$(mig_dir)/$w" "$MF" "$MT" ${MKEYS[@]+"${MKEYS[@]}"} || rc=$?
    case "$rc" in
    0) M_PHASE=moved; msave_or_say "$w"; mig_said migrate_moved "$w" "$((${#MKEYS[@]})) key(s) into $MT" ;;
    75 | 124 | 137) mig_said migrate_resume "$w" "$(tail -n 1 "$WORK/mig-move.out")"; return 0 ;;
    *) mig_end "$w" "move_failed: $(mig_script_why)" "$(tail -n 1 "$WORK/mig-move.out")"; return 0 ;;
    esac
  fi
  # A moved lease left open is the target worker's to end, at the key's first Exec: no restart.
  n="$(mig_open_leases)"
  M_OPEN="$n" M_PHASE=sent
  msave "$w" || { error "the migration state of worker $w could not be written: migrated waits"; return 0; }
  mig_send "$w"
}

# mig_end WORKER REASON [DETAIL]: a draining attempt ends before `migrated`: nothing moved yet
# (stopped, and no earlier attempt's files), the old worker serves again and `migrate_failed`; some
# keys may have moved, back first.
mig_end() {
  [[ -z "${3:-}" ]] || error "migration of $1: $3"
  if [[ "$M_PHASE" == stopped ]] && ! mig_has_files "$1"; then mig_fail "$1" "$2" 1; return 0; fi
  M_WHY="$2" M_PHASE=back
  msave_or_say "$1"
  mig_back "$1"
}

# mig_send WORKER: `migrated` (or {undo}) for the local attempt, and what its answer says (see above).
mig_send() {
  local w="$1" x
  if ((M_UNDO)); then x='{"undo":true}'
  else x="$(jq -Rsc --argjson o "$M_OPEN" '{keys: (split("\n") | map(select(length > 0))), openLeases: $o}' <"$(mig_dir)/$w.keys")"; fi
  mig_report "$w" migrated "$x"
  if [[ "$MCODE" == 200 ]]; then
    if ((M_UNDO)); then
      # The records name the old worker again: it serves its keys; the target leaves the hold.
      M_PHASE=undone_ok; msave_or_say "$w"
      mig_restore_old "$w"
      mig_said migrate_undone "$w"
    else
      M_PHASE=migrated; msave_or_say "$w"
      mig_said migrated "$w" "the records follow the files to $M_TO"
    fi
    return 0
  fi
  case "$MCODE:$MREASON" in
  409:stale | 409:host_silent | 409:not_open)
    mig_said migrate_refused "$w" "$MREASON"
    if ((M_UNDO)); then E_KEYS=''; M_PHASE=fwd; msave_or_say "$w"; mig_rollfwd "$w"
    else M_WHY="$MREASON" M_PHASE=back; msave_or_say "$w"; mig_back "$w"; fi ;;
  409:superseded) mig_superseded "$w" ;;
  400:*)
    # A body this control plane cannot take: sent again a bounded number of times, then failed.
    M_TRIES=$((M_TRIES + 1)); msave_or_say "$w"
    if ((M_TRIES < MIG_BAD_MAX)); then error "migrated for worker $w was refused 400 ($M_TRIES of $MIG_BAD_MAX): sent again next run"; return 0; fi
    error "migrated for worker $w was refused 400 $MIG_BAD_MAX times: the attempt ends here"
    if ((M_UNDO)); then M_PHASE=failed:migrated_refused; mig_tell_failed "$w"; E_KEYS=''; M_PHASE=fwd; msave_or_say "$w"; mig_rollfwd "$w"
    else M_WHY=migrated_refused M_PHASE=back; msave_or_say "$w"; mig_back "$w"; fi ;;
  *) error "migrated for worker $w was not taken (HTTP $MCODE${MREASON:+ $MREASON}): sent again next run" ;;
  esac
}

# mig_superseded WORKER: `migrated` answered superseded: a newer attempt exists. The answer read
# again: its entry, of a newer attempt to the same target, is taken over (mig_adopt, the files kept
# for it); one to another target, or none at all (the newer attempt failed too: the records name
# the old worker), moves the keys back. An answer that still lists this attempt is a stale read:
# sent again next run.
mig_superseded() {
  local w="$1" wanted
  mig_said migrate_refused "$w" superseded
  wanted="$(api GET "/v1/hosts/$SBX_HOST_ID/wanted")" || { error "superseded: the wanted state is unreadable: migrated sent again next run"; return 0; }
  mig_entries "$wanted"
  if e_get "$w"; then
    if ((E_ATT <= M_ATT)); then error "superseded, but the answer lists attempt $E_ATT: migrated sent again next run"; return 0; fi
    if [[ "$E_TO" == "$M_TO" ]]; then mig_adopt "$w"; return 0; fi
  fi
  M_UNDO=0 M_WHY=superseded M_PHASE=back
  msave_or_say "$w"
  mig_back "$w"
}

# mig_back WORKER: a forward attempt rolled back: the old worker kept stopped, every key it moved back
# (the keys file, --back with the journal), and only then the old unit enabled and started, then
# `migrate_failed` with the reason. A run that cannot finish it resumes next run.
mig_back() {
  local w="$1" rc
  mig_stop "$w" || return 0
  mig_keys_args
  if ((${#MKEYS[@]} > 0)); then
    mig_roots "$w" "$M_TO" || { error "migration of $w: no workspace roots to move its keys back between: rolled back next run"; return 0; }
    rc=0
    mig_script --back --journal "$(mig_dir)/$w" "$MF" "$MT" "${MKEYS[@]}" || rc=$?
    case "$rc" in
    0) ;;
    75 | 124 | 137) mig_said migrate_resume "$w" "$(tail -n 1 "$WORK/mig-move.out")"; return 0 ;;
    *) error "migration of $w: moving its keys back failed ($(tail -n 1 "$WORK/mig-move.out")): tried again next run"; return 0 ;;
    esac
  fi
  mig_restore_old "$w"
  # Kept failed:<reason> until migrate_failed is taken (review S3); then this host's files go.
  M_PHASE="failed:${M_WHY:-entry_left}" M_TOLD=0
  msave_or_say "$w"
  mig_tell_failed "$w"
  ((M_TOLD == 0)) || mclear "$w"
  mig_said migrate_rolled_back "$w" "${M_WHY:-entry_left}"
}

# mig_undo_move WORKER: the keys of an undo moved back, from stopped, moving or moved; then `migrated {undo}`.
mig_undo_move() {
  local w="$1" rc
  # Only out of a root this host still serves (I3): read again from this run's answer.
  mig_not_owned "$w" && return 0
  if ! mig_stopped "$M_TO" "$M_INV"; then mig_fail "$w" "$WHY" 0; return 0; fi
  if ! mig_stopped "$w"; then mig_fail "$w" "old $WHY" 0; return 0; fi
  mig_roots "$w" "$M_TO" || { mig_fail "$w" no_root 0; return 0; }
  if [[ "$M_PHASE" == stopped ]]; then
    mig_gate_ok || return 0
    { [[ -d "$(mig_dir)" ]] || mkdir -m 0700 "$(mig_dir)"; }
    (umask 077 && tr ',' '\n' <<<"$E_KEYS" | grep -E "$KEY_RE" >"$(mig_dir)/$w.keys" || true)
    M_PHASE=moving
    msave "$w" || { error "the migration state of worker $w could not be written: nothing moved"; return 0; }
  fi
  if [[ "$M_PHASE" == moving ]]; then
    mig_gate_ok || return 0
    mig_keys_args
    if ((${#MKEYS[@]} > 0)); then
      rc=0
      mig_script_undo --back --journal "$(mig_dir)/$w" "$MF" "$MT" "${MKEYS[@]}" || rc=$?
      case "$rc" in
      0) ;;
      75 | 124 | 137) mig_said migrate_resume "$w" "$(tail -n 1 "$WORK/mig-move.out")"; return 0 ;;
      *) error "migration of $w: the undo's move failed: $(tail -n 1 "$WORK/mig-move.out")"; mig_fail "$w" "move_failed: $(mig_script_why)" 0; return 0 ;;
      esac
    fi
    M_PHASE=moved; msave_or_say "$w"
  fi
  M_PHASE=sent
  msave "$w" || { error "the migration state of worker $w could not be written: migrated waits"; return 0; }
  mig_send "$w"
}

# mig_moved_back WORKER KEY: the journal says KEY went back (a back- step), this undo's or a rollback's.
mig_moved_back() { awk -v k="$2" '$1 == k && $2 ~ /^back-/ { f = 1 } END { exit !f }' "$(mig_dir)/$1" 2>/dev/null; }
# mig_rollfwd WORKER: an undo that ended before every key was back, rolled forward: the old unit kept
# stopped and disabled, the keys (the entry's, else the keys file) put back into the target's root.
# Only a key that went back is placed: its .moved-<key> mark still in the target's root, so the
# worker serving that root (here, or after a takeover another host's) refuses it until it is in
# place, and the move script drops the mark only then (final review I3); or its move back in the
# journal (its mark expired since: no token for it lives, and its sandboxes answer 503 until the
# ack). So the target is never stopped for it (I1). A key in the old root with neither is left
# there, named for the operator. Then fwd_done (activation() acks it).
mig_rollfwd() {
  local w="$1" rc k need='' roll=() left=()
  { [[ -d "$(mig_dir)" ]] || mkdir -m 0700 "$(mig_dir)"; }
  if [[ -n "$E_KEYS" ]]; then (umask 077 && tr ',' '\n' <<<"$E_KEYS" | grep -E "$KEY_RE" >"$(mig_dir)/$w.keys" || true); fi
  [[ -f "$(mig_dir)/$w.keys" ]] || : >"$(mig_dir)/$w.keys"
  mig_stop "$w" || return 0
  systemctl disable "sbx-worker@$w.service" || error "disable sbx-worker@$w.service failed"
  mig_keys_args
  if ((${#MKEYS[@]} > 0)); then
    mig_roots "$w" "$M_TO" || { error "migration of $w: no workspace roots to roll its undo forward between: tried again next run"; return 0; }
    for k in "${MKEYS[@]}"; do
      [[ -e "$MF/$k" || -e "$MF/.lease-state/$k.json" ]] || continue
      if [[ -e "$MT/.moved-$k" ]] || mig_moved_back "$w" "$k"; then roll+=("$k"); need=1; else left+=("$k"); fi
    done
    ((${#left[@]} == 0)) || error "migration of $w: ${#left[@]} key(s) in $MF went back by no step of this host's (no .moved- mark in $MT, none in the journal): left there, for the operator to check: ${left[*]}"
    if [[ -n "$need" ]]; then
      mig_gate_ok || return 0
      rc=0
      mig_script_undo --journal "$(mig_dir)/$w" "$MF" "$MT" "${roll[@]}" || rc=$?
      case "$rc" in
      0) ;;
      75 | 124 | 137) mig_said migrate_resume "$w" "$(tail -n 1 "$WORK/mig-move.out")"; return 0 ;;
      *) error "migration of $w: rolling its undo forward failed ($(tail -n 1 "$WORK/mig-move.out")): tried again next run"; return 0 ;;
      esac
    fi
  fi
  M_PHASE=fwd_done
  msave_or_say "$w"
  mig_said migrate_rolled_forward "$w" "${#roll[@]} key(s) put back in $M_TO's root"
}

# record_of_worker WORKER: this host's own template record naming the worker; nothing when none does.
record_of_worker() {
  local f
  while IFS= read -r f; do
    if [[ "$(jq -r '.worker | strings' "$f" 2>/dev/null)" == "$1" ]]; then printf '%s\n' "$f"; return 0; fi
  done < <(held_records)
}

# renew_before_start WORKER NOW: a shared agent-installed worker gets a new token before it starts
# (start_unit, and reinstall_stale's install, a restart too): a start follows a stop (a release, a
# drain, a takeover onto a host that held the build before, an admin move back), and the token it
# kept names the owner epoch of its last run here, which the relay refuses once the ownership record
# has moved on ("worker token epoch is below the ownership record's"). The new token carries the
# record's epoch. A refusal or no answer starts it on the old token, as before (release gate
# 2026-12-28). Unshared, with SBX_AGENT_RENEW=0, or for an operator's worker: nothing.
renew_before_start() {
  if [[ -n "${SBX_SHARED:-}" && "$SBX_AGENT_RENEW" == 1 ]] && shared_worker "$1" &&
    grep -q "^agent-installed $1 " "$SBX_ENV_DIR/manifest" 2>/dev/null; then
    renew_worker "$1" "$2" start || true
  fi
}

# start_unit WORKER BUILD NOW: a wanted, installed worker's start under the start limit (activation()'s
# `slots`; none left: queued for a later run), reported `attached` (or refused start_failed), counted,
# and entered in the start book. Returns at once (Type=simple): the worker attaches after this. A
# shared worker behind a closed gate is held instead (gate_holds), and nothing else is done.
start_unit() {
  local unit="sbx-worker@$1.service"
  # The shared root's gate (see the header): held, no slot taken.
  ! gate_holds "$1" || return 0
  if ((slots <= 0)); then
    queued=$((queued + 1))
    return 0
  fi
  slots=$((slots - 1))
  renew_before_start "$1" "$3"
  if systemctl start "$unit"; then
    # A start the unit's ExecCondition skipped (the gate closed since the status was read) returns 0
    # with the unit inactive: held, its slot given back, not reported attached. ConditionResult says
    # no only for that skip: a worker that ran and has exited already (a crash, a fence) is inactive
    # too, and is a start.
    if [[ -n "${SBX_SHARED:-}" ]] && shared_worker "$1" &&
      [[ "$(systemctl show -p ConditionResult --value "$unit" 2>/dev/null || true)" == no ]]; then
      slots=$((slots + 1))
      [[ " $HELD " == *" $1 "* ]] || HELD="${HELD:+$HELD }$1"
      return 0
    fi
    STARTED=$((STARTED + 1)); worker_report "$2" attached; say "{\"agent\":\"started\",\"worker\":\"$1\"}"
    [[ ! "$2" =~ $BUILD_ID_RE ]] || start_record "$1" "$2" "$3"
  else
    worker_report "$2" refused "systemctl start $unit failed" start_failed; error "start $unit failed"
  fi
}

# reinstall_stale NOW: with SBX_AGENT_INSTALL=1, the workers stale_defaults found (installed with
# another worker-defaults.env than the bundle's now) are installed again (install-host.sh --agent ...
# --force), in activation() after renew_tokens (self-serve templates §4.3, step 7's decision 4).
# install-host.sh restarts the worker, so a reinstall is a start: it takes a start slot, and a done
# one is reported `attached`, counted in started and entered in the start book.
#   - Its unit not running: reinstalled only when it is wanted now (in `run`, not graced, its memory
#     file matching); the start loop left it to this. No slot left: queued, as a start. A stopped
#     worker not wanted is left alone (it is reinstalled when next wanted). One that cannot be
#     reinstalled (no usable template record, a record of another build than the one wanted, no token
#     file) is started as it is, with the old defaults (start_unit), and an error line says why, so a
#     wanted worker never stays stopped for it.
#   - Its unit running: with a start slot free, it is asked to drain (drain_if_idle); drained, it is
#     stopped and reinstalled. Busy, or no slot free: left as it is, said, and tried again next run.
#   - Not here: a worker preemption stopped in this run (it is not started again in it), one the wanted
#     answer removes, and one whose install failed less than INSTALL_BACKOFF_S ago.
#   - A failed reinstall leaves no worker (install-host.sh rolls an --agent install back to nothing):
#     the slot is given back, the stop it made (if any) is reported `detached`, and it is install_failed
#     (reported with the redacted reason, the back-off written, an error line). The worker is then
#     installed again, after the back-off, as any wanted worker this host lacks.
reinstall_stale() {
  local now="$1" w rec snap b tf unit t rc why eg was wb
  [[ "$SBX_AGENT_INSTALL" == 1 && -s "$WORK/stale-defaults" ]] || return 0
  while IFS= read -r w; do
    [[ "$w" =~ $WORKER_RE ]] || continue
    if grep -qxF -- "$w" "$WORK/preempted" 2>/dev/null || grep -qxF -- "$w" "$WORK/remove.workers" 2>/dev/null; then continue; fi
    # Being drained: drain_builds' alone (a reinstall would stop and start it under the drain).
    if grep -qxF -- "$w" "$WORK/drain.workers" 2>/dev/null || grep -qxF -- "$w" "$WORK/migrate.workers" 2>/dev/null; then continue; fi
    t="$(head -n 1 "$SBX_SRV/install-failed/$w" 2>/dev/null | cut -f1)" || t=''
    if [[ "$t" =~ ^[0-9]{1,12}$ ]] && ((now >= t && now - t < INSTALL_BACKOFF_S)); then continue; fi
    unit="sbx-worker@$w.service" was=0 wb=''
    if systemctl is-active --quiet "$unit"; then
      was=1
      # Behind the shared root's closed gate a running shared worker is the recovery's to stop: not
      # drained, stopped or reinstalled here.
      ! gate_closed "$w" || continue
    else
      # Stopped: only a worker wanted now (in `run`, not graced, its memory file matching: the start
      # loop's own refusal says so otherwise) is reinstalled, as its start.
      wb="$(awk -F'\t' -v w="$w" '$1 == w { print $2; exit }' "$WORK/run.tsv")"
      [[ -n "$wb" ]] || continue
      if grep -qxF -- "$wb" "$WORK/graced.ids" || grep -qxF -- "$wb" "$WORK/memfile-mismatch"; then continue; fi
      # Behind the shared root's closed gate: held (a reinstall starts the unit).
      ! gate_holds "$w" || continue
    fi
    rec="$(record_of_worker "$w")" snap='' b='' tf="$SBX_ENV_DIR/workers/$w.token" why=''
    [[ -z "$rec" ]] || { snap="$(jq -r '.snapshot | strings' "$rec" 2>/dev/null)" || snap=''; b="$(jq -r '.manifest_hash | strings' "$rec" 2>/dev/null)" || b=''; }
    # This host's bounds now refuse it (agent_guard; with no record, no template id is allowed unless
    # '*'): never reinstalled, nor started by this path.
    if [[ -n "$rec" ]] && why="$(agent_guard "$rec")" && [[ -n "$why" ]]; then
      error "worker $w: worker-defaults.env changed, but $why; not reinstalled"
      continue
    fi
    if ! [[ "$snap" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$rec" == "$SBX_SRV/templates/$snap.json" && "$b" =~ $DIGEST_RE ]]; then
      why='no template record to reinstall it from'
    elif ((!was)) && [[ "$b" != "$wb" ]]; then
      why='its template record is of another build than the one wanted'
    elif [[ ! -s "$tf" ]]; then
      why='it has no token file to reinstall it with'
    fi
    if [[ -n "$why" ]]; then
      if ((was)); then
        error "worker $w: worker-defaults.env changed, but $why; it runs on with the old defaults"
      else
        error "worker $w: worker-defaults.env changed, but $why; started with the old defaults"
        start_unit "$w" "$wb" "$now"
      fi
      continue
    fi
    if ((was)); then
      if ((slots <= 0)); then
        say "{\"agent\":\"waiting\",\"worker\":\"$w\",\"why\":\"worker-defaults.env changed: reinstalled when a start slot is free\"}"
        continue
      fi
      if [[ "$(drain_if_idle "$w")" != drained ]]; then
        say "{\"agent\":\"waiting\",\"worker\":\"$w\",\"why\":\"worker-defaults.env changed: reinstalled once idle\"}"
        continue
      fi
      systemctl stop "$unit" || { error "stop $unit failed after it drained: not reinstalled (its drain undoes itself)"; continue; }
    elif ((slots <= 0)); then
      queued=$((queued + 1))
      continue
    fi
    slots=$((slots - 1))
    eg=()
    [[ "$(jq -r '.egress' "$rec" 2>/dev/null)" != false ]] || eg=(--no-egress)
    # The reinstall starts the worker with the token file: renewed first, as for any start (PR #1459
    # review).
    renew_before_start "$w" "$now"
    rc=0
    "$SBX_INSTALL_HOST" --agent "$SBX_AGENT_BUNDLE" --token-file "$tf" --snapshot "$snap" --no-wait ${eg[@]+"${eg[@]}"} --force \
      </dev/null >"$WORK/install-$w.log" 2>&1 || rc=$?
    if ((rc != 0)); then
      slots=$((slots + 1))
      why="$( { grep -F 'install-host.sh: ' "$WORK/install-$w.log" || true; } |
        { grep -v 'everything it wrote for .* is removed (shared units kept)$' || true; } | tail -n 1 | redact | cut -c1-500)"
      [[ -n "$why" ]] || why="install-host.sh exited $rc"
      [[ -e "$tf" ]] || rm -f -- "$tf.times"
      if ((was)); then STOPPED=$((STOPPED + 1)); worker_report "$b" detached; fi
      install_failed "$w" "$b" "$now" "reinstall for changed worker-defaults.env: $why"
      continue
    fi
    rm -f -- "$SBX_SRV/install-failed/$w"
    STARTED=$((STARTED + 1))
    worker_report "$b" attached
    start_record "$w" "$b" "$now"
    say "{\"agent\":\"reinstalled\",\"worker\":\"$w\",\"why\":\"worker-defaults.env changed\"}"
  done < <(sort -u "$WORK/stale-defaults")
}

# Start what is wanted and installed; stop what is not wanted (the control plane leaves out a worker
# with live sandboxes). Readiness is the relay's attached record; a refusal with a code can make a
# placed build read unavailable. Under a lock, so
# the build poll's pass and the --wanted-only one never start or stop the same worker at once; the
# one that does not get it skips (the other is applying the same wanted state). At most
# SBX_START_CONCURRENCY workers are starting at once (the start limit, see the header); a start is
# never waited on.
activation() {
  local wanted w b unit now has=0 slots queued=0 graced=0
  exec 9>"$SBX_SRV/.activation.lock"
  if ! flock -n 9; then
    say '{"agent":"skipped","why":"another run is applying the wanted state"}'
    exec 9>&-
    return 0
  fi
  # Long-polling (#1281), the read asks for the state's version (wait=0: answered at once), the
  # `since` of the next held read; without it the read is as before.
  if ! wanted="$(api GET "/v1/hosts/$SBX_HOST_ID/wanted$( ((SBX_AGENT_WANTED_WAIT_S > 0)) && printf '?wait=0')")"; then
    error 'wanted state unreadable'; exec 9>&-; return 0
  fi
  # Kept for egress(), which takes its egressSids from this read rather than asking again.
  (umask 077 && printf '%s' "$wanted" >"$WORK/wanted.json")
  if ! jq -e '(.run | type) == "array" and (.stop | type) == "array"' >/dev/null 2>&1 <<<"$wanted"; then
    error 'wanted state malformed'; exec 9>&-; return 0
  fi
  now="$(date +%s)"
  # The shared root's gate at this activation (see the header), read again: a build poll's activation
  # comes after its builds.
  HELD='' SHARED_GATE='' SHARED_SUMMARY=''
  if [[ -n "${SBX_SHARED:-}" ]]; then
    shared_status
    SHARED_GATE="$SHARED_STATE"
  fi
  jq -r '.run[] | [.worker, .buildId] | @tsv' <<<"$wanted" >"$WORK/run.tsv"
  : >"$WORK/starting.ids"
  if jq -e '(.starting | type) == "array"' >/dev/null 2>&1 <<<"$wanted"; then
    has=1
    jq -r '.starting[] | strings' <<<"$wanted" >"$WORK/starting.ids"
  fi
  # The idle grace's builds: kept running, never started. Absent: none. The last
  # answer's list ($SBX_SRV/graced, 0600) says which stop ends a grace.
  jq -r 'if (.graced | type) == "array" then .graced[] | strings else empty end' <<<"$wanted" >"$WORK/graced.ids" 2>/dev/null ||
    : >"$WORK/graced.ids"
  if [[ -f "$SBX_SRV/graced" ]]; then cp "$SBX_SRV/graced" "$WORK/graced.prev"; else : >"$WORK/graced.prev"; fi
  (umask 077 && cat "$WORK/graced.ids" >"$SBX_SRV/graced.tmp") && mv -f "$SBX_SRV/graced.tmp" "$SBX_SRV/graced"
  # Stops first, so a slot (or the memory) a stopped worker frees is free before a start uses it.
  while IFS=$'\t' read -r w b; do
    [[ "$w" =~ $WORKER_RE ]] || { error 'a worker id to stop is malformed'; continue; }
    unit="sbx-worker@$w.service"
    systemctl is-active --quiet "$unit" || continue
    if systemctl stop "$unit"; then
      # A stop of a worker the idle grace kept is logged as such: a wanted build needed
      # its slot, its grace ended, or its build was released with stopNow.
      STOPPED=$((STOPPED + 1)); worker_report "$b" detached; say "{\"agent\":\"stopped\",\"worker\":\"$w\"$(! grep -qxF -- "$b" "$WORK/graced.prev" || printf ',"was":"graced"')}"
    else
      error "stop $unit failed"
    fi
  done < <(jq -r '.stop[] | [.worker, .buildId] | @tsv' <<<"$wanted")
  # The maintenance drain after the stops, then its undo and the lost-file sweep, then preemption, which
  # leaves a draining worker alone; all before the starts (and the start book: a worker stopped for
  # them is no longer starting).
  mig_activation "$wanted"
  drain_builds "$wanted"
  drain_undo
  drain_sweep "$wanted"
  preemption "$wanted"
  # The start book after the stops: a worker stopped just now is no longer starting.
  start_book "$now" "$has"
  slots=$((SBX_START_CONCURRENCY - INFLIGHT))
  stale_defaults
  while IFS=$'\t' read -r w b; do
    [[ "$w" =~ $WORKER_RE ]] || { error 'a wanted worker id is malformed'; continue; }
    unit="sbx-worker@$w.service"
    # Stopped for preemption in this run: not started again in it (the answer still lists it in run).
    if [[ -s "$WORK/preempted" ]] && grep -qxF -- "$w" "$WORK/preempted"; then continue; fi
    # Being drained: never started here (the control plane lists it in drain, not in run).
    if [[ -s "$WORK/drain.workers" ]] && grep -qxF -- "$w" "$WORK/drain.workers"; then continue; fi
    # Named by a migration (the old worker, an undo's target): its steps start it, or lift the hold.
    if [[ -s "$WORK/migrate.workers" ]] && grep -qxF -- "$w" "$WORK/migrate.workers"; then continue; fi
    if [[ -s "$WORK/graced.ids" ]] && grep -qxF -- "$b" "$WORK/graced.ids"; then
      # A grace keeps a running worker; it never starts one (its unit stopped since the inventory).
      if systemctl is-active --quiet "$unit"; then graced=$((graced + 1)); fi
      continue
    fi
    if ! installed_worker "$w"; then
      # Installed here when SBX_AGENT_INSTALL=1 (it takes a start slot), refused otherwise; held
      # behind the shared root's closed gate (an install writes the shared root and starts the unit).
      if [[ "$SBX_AGENT_INSTALL" == 1 ]] && gate_holds "$w"; then continue; fi
      install_worker_agent "$w" "$b" "$now"
      continue
    fi
    systemctl is-active --quiet "$unit" && continue
    # A build whose memory file does not match its guest size (memory_report) is never started here,
    # whatever the control plane asks (one older than openapi 1.12.0 does not read memfileMismatch).
    if [[ -s "$WORK/memfile-mismatch" ]] && grep -qxF -- "$b" "$WORK/memfile-mismatch"; then
      memfile_refusal "$w" "$b"
      continue
    fi
    # A stopped worker whose worker-defaults.env changed is started by its reinstall (reinstall_stale).
    if [[ -s "$WORK/stale-defaults" ]] && grep -qxF -- "$w" "$WORK/stale-defaults"; then continue; fi
    # The start limit: with no slot left, it waits for a later run (in order: it goes first then).
    start_unit "$w" "$b" "$now"
  done <"$WORK/run.tsv"
  ((graced == 0)) || GRACE_SUMMARY=",\"graced\":$graced"
  renew_tokens "$now"
  jq -r 'if (.remove | type) == "array" then .remove[] | .worker | strings else empty end' <<<"$wanted" >"$WORK/remove.workers" 2>/dev/null ||
    : >"$WORK/remove.workers"
  reinstall_stale "$now"
  gate_said
  if ((queued > 0)); then
    START_SUMMARY=",\"startQueued\":$queued"
    say "{\"agent\":\"queued\",\"workers\":$queued,\"why\":\"$INFLIGHT starting, SBX_START_CONCURRENCY $SBX_START_CONCURRENCY: started in a later run\"}"
  fi
  # A control plane older than API 1.19.0 sends no `remove`.
  [[ "$(jq -r '.remove | type' <<<"$wanted")" != array ]] || removal "$wanted"
  exec 9>&-
}

# The retired builds the control plane names for removal (§6.1 step 7), after `stop` in the same run.
# The snapshot is found from this host's own template record whose manifest hash is the build id AND
# whose worker is the one named, never from a path the control plane sends; nothing else is deleted,
# and a name no record matches deletes nothing. A running worker is not removed (the control plane
# leaves out one with a live sandbox, and this checks again): it is skipped until it is stopped. The
# worker is uninstalled first (install-host.sh --uninstall --keep-shared: its own files only, so
# the last worker's removal leaves the shared units, moca-egress and its credential injection for
# the next one; its workspace data stays for the janitor), then the snapshot directory and its
# record go. Each removal is reported `removed`.
removal() {
  local w b rec snap
  while IFS=$'\t' read -r w b; do
    [[ "$w" =~ $WORKER_RE ]] || { error 'a worker id to remove is malformed'; continue; }
    [[ "$b" =~ $DIGEST_RE ]] || { error 'a build id to remove is malformed'; continue; }
    rec="$(record_of "$b" "$w")"
    [[ -n "$rec" ]] || { error "no template record here for build $b of worker $w"; continue; }
    # A string only: a missing or non-string `snapshot` is empty (never the word null), and refused.
    snap="$(jq -r '.snapshot | strings' "$rec" 2>/dev/null)" || snap=''
    # One plain entry under snapshots/: no slash, and no leading dot (no ., .. or hidden entry).
    [[ "$snap" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { error 'a template record names a bad snapshot'; continue; }
    if systemctl is-active --quiet "sbx-worker@$w.service"; then
      say "{\"agent\":\"skipped\",\"worker\":\"$w\",\"why\":\"still running: removed once it is stopped\"}"
      continue
    fi
    if [[ -f "$SBX_ENV_DIR/workers/$w.env" ]]; then
      # A unit from before SBX_INSTALL_HOST was set points nowhere: say where, every run, until fixed.
      [[ -x "$SBX_INSTALL_HOST" ]] || { error "no install-host.sh at $SBX_INSTALL_HOST (set SBX_INSTALL_HOST): worker $w not removed"; continue; }
      # $WORK goes at exit: the uninstall's last lines go with the error, to the journal. No stdin: the
      # remove list is this loop's.
      "$SBX_INSTALL_HOST" --uninstall "$w" --keep-shared </dev/null >"$WORK/uninstall-$w.log" 2>&1 ||
        { error "install-host.sh --uninstall $w failed: $(tail -n 3 "$WORK/uninstall-$w.log" | tr '\n' ' ')"; continue; }
    fi
    # The record goes only once the snapshot is gone, so a failed delete is retried next run and the
    # snapshot is never left on disk with no record to find it by.
    rm -rf -- "${SBX_SRV:?}/snapshots/$snap" && [[ ! -e "$SBX_SRV/snapshots/$snap" ]] ||
      { error "could not delete snapshot $snap: kept its record, retried next run"; continue; }
    rm -f -- "$rec" || { error "could not delete the template record of $snap"; continue; }
    # An agent install's leftovers: its back-off, its token and its token's times (the uninstall took
    # the token, but an install that failed before install-host.sh's rollback trap left it).
    rm -f -- "$SBX_SRV/install-failed/$w" "$SBX_SRV/renew-refused/$w" "$SBX_ENV_DIR/workers/$w.token" \
      "$SBX_ENV_DIR/workers/$w.token.times"
    # A copy's leftovers (copy_builds): its .copy- dir and its markers.
    rm -rf -- "${SBX_SRV:?}/snapshots/.copy-$snap"
    rm -f -- "$SBX_SRV/copying/${b#sha256:}" "$SBX_SRV/copy-probe-failed/${b#sha256:}"
    REMOVED=$((REMOVED + 1)); worker_report "$b" removed; say "{\"agent\":\"removed\",\"worker\":\"$w\"}"
  done < <(jq -r '.remove[] | [.worker, .buildId] | @tsv' <<<"$1")
}

# The distribution copy (host failover §5): `publish` names a build this host built and holds
# ({template, buildId, worker}), `unpublish` a retired one's dist copy ({buildId, snapshot}). The
# snapshot to publish is found as removal() finds it, from this host's own template record of the
# build and worker, never from a name the control plane sends. A dist copy,
# $SBX_SHARED/dist/<snapshot>/, holds the snapshot directory's files as they were sealed (cp -a: the
# modes kept) and, beside them, the build's template record as template-record.json, with
# template-record.name holding the record's own file name (its basename under templates/, and a
# newline), so a copying host restores the record byte for byte, under its name. A copy is made in
# dist/.tmp/<host id>/<snapshot>.<pid> (each host its own directory, on the same filesystem), synced,
# then renamed into place: a dist copy is whole or absent. Each is reported to
# POST /v1/hosts/<id>/distribution: `published` with the copy's size (sizeBytes), `unpublished`. A
# failure is an error line and no report: the control plane lists the build again, so the next run
# retries it. Without SBX_SHARED, each entry is an error line, no more.
dist_report() { # dist_report BODY_JSON
  printf '%s' "$1" >"$WORK/distribution.json"
  api POST "/v1/hosts/$SBX_HOST_ID/distribution" "$WORK/distribution.json" >/dev/null
}

# dist_bytes DIR FILE...: the bytes of DIR's regular files and of each FILE, summed from file_size.
# Regular files only: a directory's own size is no measure (CephFS can report a directory's recursive
# bytes as its size). Fails when one cannot be read.
dist_bytes() {
  local f s n=0 d="$1"
  shift
  while IFS= read -r -d '' f; do
    s="$(file_size "$f")"; [[ "$s" =~ ^[0-9]+$ ]] || return 1; n=$((n + s))
  done < <(find "$d" -type f -print0)
  for f in "$@"; do s="$(file_size "$f")"; [[ "$s" =~ ^[0-9]+$ ]] || return 1; n=$((n + s)); done
  printf '%s' "$n"
}

# dist_rename TMP DEST: TMP renamed to DEST, never into a DEST that is a directory (mv -T, GNU: one
# rename). Where mv has no -T (a developer's Mac), only while DEST is absent: a check, then the move,
# not race-free, which only a test run on a Mac relies on.
dist_rename() {
  if mv --version >/dev/null 2>&1; then mv -T -- "$1" "$2"; else [[ ! -e "$2" ]] && mv -- "$1" "$2"; fi
}

# distribution: the distribution step of a --once run, after activation() and outside its lock, so a
# multi-GiB copy never holds off a start, a stop or a removal, and never runs in the --wanted-only unit
# (its 5 min TimeoutStartSec would kill a long copy over and over). Its own lock,
# $SBX_SRV/.dist.lock (flock -n): held, the step is skipped with a note and the next poll does it. The
# lists come from the wanted state activation() kept ($WORK/wanted.json), or one read here when it
# kept none (the activation lock was held). Under the lock no other run of this host's is copying, so
# this host's leftover temp copies (a run that died part way) are cleared first, any snapshot's, and
# so are its dead copies' .copy- dirs and copying markers (taking the lock for them alone when the
# answer has no list); another host's .tmp/<host id>/ is never touched. A leftover that cannot be
# removed (an NFS silly-rename file, EIO) is an error line, never the end of the run. Publish,
# unpublish, then copy_builds, under the one lock.
distribution() {
  local wanted='' t s
  [[ ! -s "$WORK/wanted.json" ]] || wanted="$(<"$WORK/wanted.json")"
  if ! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$wanted"; then
    wanted="$(api GET "/v1/hosts/$SBX_HOST_ID/wanted$( ((SBX_AGENT_WANTED_WAIT_S > 0)) && printf '?wait=0')")" ||
      { error 'wanted state unreadable: distribution skipped'; return 0; }
  fi
  # One older than the distribution (host failover §5), or a host not `shared`, gets no list; the step
  # still takes the lock to sweep a dead copy's leftovers.
  jq -e '(.publish | type) == "array" or (.unpublish | type) == "array" or (.copy | type) == "array"' >/dev/null 2>&1 <<<"$wanted" ||
    copy_leftovers || return 0
  exec 7>"$SBX_SRV/.dist.lock"
  if ! flock -n 7; then
    say '{"agent":"skipped","why":"another run holds the distribution lock: publishing waits for the next poll"}'
    exec 7>&-
    return 0
  fi
  if [[ -n "${SBX_SHARED:-}" && -d "$SBX_SHARED/dist/.tmp/$SBX_HOST_ID" ]]; then
    for t in "$SBX_SHARED/dist/.tmp/$SBX_HOST_ID"/*; do [[ ! -e "$t" ]] || rm -rf -- "$t" || error "cannot clear leftover $t"; done
  fi
  # So are this host's copies (copy_builds): a .copy- dir or a copying marker is a run's that died.
  # A marker's snapshot directory goes too when no record holds it (a run that died after the rename
  # and before the record), unless the marker says `in-place` (a snapshot probed in place, which this
  # agent did not put there); any other snapshot directory, an operator's included, is never touched.
  for t in "$SBX_SRV"/copying/*; do
    [[ -f "$t" ]] || continue
    s="$(head -n 1 "$t" 2>/dev/null)" || s=''
    [[ "$(sed -n 2p "$t" 2>/dev/null)" != in-place ]] || s=''
    if [[ "$s" =~ $COPY_RE && -e "$SBX_SRV/snapshots/$s" ]] && ! snapshot_held "$s"; then
      rm -rf -- "${SBX_SRV:?}/snapshots/$s" || error "cannot clear leftover $SBX_SRV/snapshots/$s"
    fi
  done
  for t in "$SBX_SRV"/snapshots/.copy-* "$SBX_SRV"/copying/*; do [[ ! -e "$t" ]] || rm -rf -- "$t" || error "cannot clear leftover $t"; done
  [[ "$(jq -r '.publish | type' <<<"$wanted")" != array ]] || publish "$wanted"
  [[ "$(jq -r '.unpublish | type' <<<"$wanted")" != array ]] || unpublish "$wanted"
  [[ "$(jq -r '.copy | type' <<<"$wanted")" != array ]] || copy_builds "$wanted"
  exec 7>&-
}

publish() {
  local b w rec snap tmpd dest tmp size
  while IFS=$'\t' read -r b w; do
    [[ "$b" != '!' ]] || { error 'a publish entry is not an object'; continue; }
    [[ -n "${SBX_SHARED:-}" ]] || { error "publish of build $b skipped: SBX_SHARED is not set on this host"; continue; }
    [[ "$w" =~ $WORKER_RE ]] || { error 'a worker id to publish is malformed'; continue; }
    [[ "$b" =~ $DIGEST_RE ]] || { error 'a build id to publish is malformed'; continue; }
    rec="$(record_of "$b" "$w")"
    [[ -n "$rec" ]] || { error "no template record here for build $b of worker $w: not published"; continue; }
    snap="$(jq -r '.snapshot | strings' "$rec" 2>/dev/null)" || snap=''
    [[ "$snap" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { error 'a template record names a bad snapshot'; continue; }
    [[ -f "$SBX_SRV/snapshots/$snap/manifest.json" ]] || { error "publish of $snap: no sealed snapshot here (no manifest.json)"; continue; }
    dest="$SBX_SHARED/dist/$snap" tmpd="$SBX_SHARED/dist/.tmp/$SBX_HOST_ID"
    if [[ -e "$dest" ]]; then
      # Already there: the same build's (a lost report) or a rebuild's of the same bytes, reported
      # again without a copy; another manifest under the name is not this build's to replace.
      cmp -s -- "$dest/manifest.json" "$SBX_SRV/snapshots/$snap/manifest.json" ||
        { error "publish of $snap refused: $dest holds another manifest"; continue; }
    else
      mkdir -p -- "$tmpd" || { error "publish of $snap: cannot create $tmpd"; continue; }
      tmp="$tmpd/$snap.$$"
      if ! { cp -a -- "$SBX_SRV/snapshots/$snap" "$tmp" && cp -a -- "$rec" "$tmp/template-record.json" &&
        printf '%s\n' "${rec##*/}" >"$tmp/template-record.name" &&
        { sync -f "$tmp" 2>/dev/null || sync; } && dist_rename "$tmp" "$dest"; } >"$WORK/publish.log" 2>&1; then
        rm -rf -- "$tmp" || error "publish of $snap: cannot clear $tmp"
        error "publish of $snap failed: $(tail -n 3 "$WORK/publish.log" | tr '\n' ' ')"
        continue
      fi
    fi
    # The sealed snapshot's files here (local storage) and the dist copy's two record files.
    size="$(dist_bytes "$SBX_SRV/snapshots/$snap" "$dest/template-record.json" "$dest/template-record.name")" || size=''
    [[ "$size" =~ ^[1-9][0-9]*$ ]] || { error "publish of $snap: cannot measure its size"; continue; }
    dist_report "$(jq -cn --arg b "$b" --arg s "$snap" --argjson n "$size" '{event: "published", buildId: $b, snapshot: $s, sizeBytes: $n}')" ||
      { error "distribution report for $b failed"; continue; }
    say "{\"agent\":\"published\",\"snapshot\":\"$snap\",\"sizeBytes\":$size}"
  done < <(jq -r '.publish[] | if type == "object" then [(.buildId | tostring), (.worker | tostring)] else ["!", ""] end | @tsv' <<<"$1")
}

unpublish() {
  local b snap dest h
  while IFS=$'\t' read -r b snap; do
    [[ "$b" != '!' ]] || { error 'an unpublish entry is not an object'; continue; }
    [[ -n "${SBX_SHARED:-}" ]] || { error "unpublish of build $b skipped: SBX_SHARED is not set on this host"; continue; }
    [[ "$b" =~ $DIGEST_RE ]] || { error 'a build id to unpublish is malformed'; continue; }
    # One plain entry under dist/, as a snapshot name: never a path, a parent or the .tmp directory.
    [[ "$snap" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { error 'a snapshot to unpublish is malformed'; continue; }
    dest="$SBX_SHARED/dist/$snap"
    # The name is the control plane's: a dist copy is deleted only when its own record is the named
    # build's. One already gone is reported again (a lost report).
    if [[ -e "$dest" ]]; then
      h="$(jq -r '.manifest_hash | strings' "$dest/template-record.json" 2>/dev/null)" || h=''
      [[ "$h" == "$b" ]] || { error "unpublish of $snap refused: its template record is not build $b's"; continue; }
    fi
    rm -rf -- "$dest" && [[ ! -e "$dest" ]] || { error "could not delete $dest: retried next run"; continue; }
    dist_report "$(jq -cn --arg b "$b" '{event: "unpublished", buildId: $b}')" || { error "distribution report for $b failed"; continue; }
    say "{\"agent\":\"unpublished\",\"snapshot\":\"$snap\"}"
  done < <(jq -r '.unpublish[] | if type == "object" then [(.buildId | tostring), (.snapshot | tostring)] else ["!", ""] end | @tsv' <<<"$1")
}

# The copy (host failover §5): `copy` names a build another host published ({template, buildId,
# worker, snapshot, sizeBytes}), for this host to hold. At most one copy a run (a run stays bounded;
# the control plane lists the rest again), under the distribution lock, after publish and unpublish.
# No bytes are held that this host did not probe-restore:
#   1. A build this host holds already (a record with its manifest hash), or one copied in this run,
#      is a repeat: nothing done. A snapshot directory already there with the dist copy's manifest
#      and no record (an operator's copy, say) is probed and verified in place (below) rather than
#      copied again, read-only: a failure leaves it as it is, and says so in its reason; one with
#      another manifest is refused.
#   2. A microvm-worker (SBX_WORKER_BIN) without -probe-restore, as an older build has, is refused
#      before anything is copied (upgrade the host). So is a build this host's install would refuse
#      (copy_guard, on the dist copy's record and manifest): refused for this host's bounds (or an
#      egress CA it cannot read), incompatible for a snapshot that does not trust this host's egress
#      CA. Free disk less the
#      copy's size (GiB, rounded up) below SBX_DISK_FLOOR_GB: `disk`, and the step ends.
#   3. $SBX_SRV/copying/<hex> (holding the snapshot name, and `in-place` on a second line for a
#      snapshot probed in place, which the sweep then leaves) is written, so every inventory (either
#      unit's) lists the build in `copying` until the record is written or the failure reported.
#   4. The dist copy is copied (cp -a, the sealed modes kept) to snapshots/.copy-<snapshot>, its two
#      record files kept apart; the dist copy must still be there with the same manifest afterwards
#      (copy_failed). The record's name (template-record.name) must be a plain .json name, checked
#      before any use of it; the manifest's hash and the record's manifest_hash must be the build id,
#      its schema the template record's and its snapshot and worker the entry's (hash_mismatch
#      otherwise, for each). copy_guard runs again on the copied record and manifest.
#   5. microvm-worker -probe-restore DIR (the .copy- dir, or the snapshot in place) verifies every file
#      in full and restores one VM from it, run with the worker defaults
#      ($SBX_AGENT_BUNDLE/worker-defaults.env, when readable), the VMM settings sbx-worker@.service sets
#      (kept in step with it by hand), SH_PARENT_CGROUP sbx.slice/sbx-probe.slice (so no worker may be
#      named `probe`: WORKER_RE) and the workers' jail base, SH_CHROOT_BASE=$SBX_SRV/jail (the probe
#      works in its own probe/ under it), with fd 7 (the lock) closed. Its exit: 0 held; 2
#      hash_mismatch; 3 (another instance type, from a metadata service) incompatible; 4 (the
#      snapshot's load, resume or `true` failed) copy_failed the first time, with
#      $SBX_SRV/copy-probe-failed/<hex>, and incompatible the second time in a row (the marker there);
#      6 (another instance type, read from the DMI fallback: not proven) refused; 5, or anything
#      else, copy_failed. Any exit but 4 removes the marker. The reason is the probe's
#      last stderr line, redacted.
#   6. The .copy- dir is renamed onto snapshots/<snapshot> (mv -T) and synced (sync -f where it has
#      it). -verify-snapshot then runs on it under its final name, seeding the workers' verify cache
#      ($SBX_SRV/verify-cache); any exit but 0 (1: it did not verify, 2: a bad cache setting) removes
#      the directory and is hash_mismatch: the bytes about to be held are not proven the probed ones.
#   7. The record goes last, byte for byte, as templates/<its name> (a .tmp, then a rename, then a
#      sync): only then is the build held (held_records). Logged `copied`. A record that cannot be
#      written takes the snapshot directory with it and is copy_failed.
# snapshots/ and templates/ are made with copying/ when missing: only template-build.sh makes them, and
# a host that never built anything is the usual copy target.
# A failure removes the .copy- dir (never a snapshot probed in place) and the marker, and is reported
# copy_failed {code, reason, inPlace when probed in place}. `refused` is a refusal that moves no bytes
# or always recurs (this host's install bounds or egress CA, a name taken on this host, a worker binary
# without -probe-restore, probe exit 6): retried after its backoff, never counted as pending disk;
# `copy_failed` a failure once bytes moved. A 404 answer (the build retired or unknown) is
# final, a note; any other failed report an error line (the control plane lists the copy again).
# Without SBX_SHARED each entry is an error line. A marker left by a run that died is swept with the
# snapshot directory it names, if no record holds it (distribution()).
COPY_RE='^[A-Za-z0-9][A-Za-z0-9._-]*$'

# copy_report BUILD CODE REASON: the copy_failed report (REASON redacted, at most 500 characters),
# through api_status so a 404 is told apart. True once the control plane has it, or answered 404 (the
# build retired or unknown: final, nothing to retry); false, with an error line, for any other answer.
# `inPlace: true` when the copy was of a snapshot probed in place (copy_builds' local `inplace`, read
# through bash's dynamic scope), which moves no bytes: the control plane counts no disk for its retry.
copy_report() {
  local st why
  why="$(printf '%s' "$3" | redact | cut -c1-500)"
  printf '%s' "$(jq -cn --arg b "$1" --arg c "$2" --arg r "$why" --argjson p "$((${inplace:-0} == 1))" \
    '{event: "copy_failed", buildId: $b, code: $c, reason: $r} + (if $p == 1 then {inPlace: true} else {} end)')" >"$WORK/distribution.json"
  st="$(api_status POST "/v1/hosts/$SBX_HOST_ID/distribution" "$WORK/distribution.json" "$WORK/distribution.answer")"
  case "$st" in
  2[0-9][0-9]) say "{\"agent\":\"copy_failed\",\"buildId\":\"$1\",\"code\":\"$2\",\"why\":$(jq -Rn --arg w "$why" '$w')}" ;;
  404) say "{\"agent\":\"note\",\"buildId\":\"$1\",\"why\":\"copy_failed ($2) answered 404: the build is retired or unknown, nothing more to do\"}" ;;
  *) error "copy_failed report for $1 ($2: $why) failed with $st: the control plane lists the copy again"; return 1 ;;
  esac
}

# copy_fail BUILD SNAPSHOT CODE REASON: a failed copy cleaned up (its .copy- dir, then its copying
# marker, once the failure is reported or the report failed) and reported, as copy_report.
copy_fail() {
  local rc=0
  rm -rf -- "${SBX_SRV:?}/snapshots/.copy-$2"
  copy_report "$1" "$3" "$4" || rc=$?
  rm -f -- "$SBX_SRV/copying/${1#sha256:}"
  return "$rc"
}

# held_build BUILD: true when this host holds the build (a record with its manifest hash).
held_build() {
  local rec
  while IFS= read -r rec; do
    jq -e --arg b "$1" '.manifest_hash == $b' "$rec" >/dev/null 2>&1 && return 0
  done < <(held_records)
  return 1
}

# The VMM settings sbx-worker@.service sets (its Environment= lines a worker's run depends on).
WORKER_UNIT_ENV=(SH_JAILER_BIN=/usr/local/bin/jailer SH_FIRECRACKER_BIN=/usr/local/bin/firecracker SH_VMM=firecracker)
# probe_env: the probe's environment into PROBE_ENV: the VMM settings sbx-worker@.service sets, the
# worker defaults' KEY=VALUE lines (never sourced), then the probe slice and the workers' jail base.
probe_env() {
  local line f="$SBX_AGENT_BUNDLE/worker-defaults.env"
  PROBE_ENV=("${WORKER_UNIT_ENV[@]}")
  if [[ -r "$f" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ ! "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || PROBE_ENV+=("$line")
    done <"$f"
  fi
  PROBE_ENV+=(SH_PARENT_CGROUP=sbx.slice/sbx-probe.slice "SH_CHROOT_BASE=$SBX_SRV/jail")
}

# copy_leftovers: true when a copy's leftovers (a .copy- dir, a copying marker) are on this host.
copy_leftovers() {
  local t
  for t in "$SBX_SRV"/snapshots/.copy-* "$SBX_SRV"/copying/*; do [[ ! -e "$t" ]] || return 0; done
  return 1
}

# copy_name NAME: true for a record name this host may write: a plain .json name under templates/.
copy_name() { [[ "$1" =~ $COPY_RE && "$1" == *.json ]]; }

# snapshot_held SNAPSHOT: true when a held record names the snapshot directory.
snapshot_held() {
  local rec
  while IFS= read -r rec; do
    jq -e --arg s "$1" '.snapshot == $s' "$rec" >/dev/null 2>&1 && return 0
  done < <(held_records)
  return 1
}

# ca_fingerprint CRT -> the hex sha256 of the certificate's DER form, as install-host.sh's own
# ca_fingerprint (and build-snapshot.sh's egress_ca_sha256) has it; fails when it cannot be read.
ca_fingerprint() {
  local der="$WORK/ca.der"
  command -v openssl >/dev/null && openssl x509 -in "$1" -outform DER >"$der" 2>/dev/null &&
    sha256sum "$der" | cut -d' ' -f1
}

# copy_guard RECORD MANIFEST: what install-host.sh --agent would refuse of this build on this host,
# as "CODE<tab>REASON", nothing when it would install it; checked before a copy moves any bytes, so a
# copy is held only where its worker can run. install-host.sh cannot be sourced (it runs on load), so
# its check_snapshot_ca is mirrored here, kept in step by hand:
# - this host's bounds (agent_guard): refused (retried, as a setting can change, but never counted
#   as pending disk: no bytes move for it);
# - with egress credentials on (the drop-in) and a record whose egress is not false (install-host.sh
#   is run without --no-egress), the manifest's egress_ca_sha256 must be this host's CA's: each host
#   generates its own, so a build of another host's CA is incompatible (it cannot run here until it
#   is rebuilt against a CA the hosts share). No CA to read (or no openssl): refused.
copy_guard() {
  local why want got crt
  why="$(agent_guard "$1")"
  [[ -z "$why" ]] || { printf 'refused\t%s' "$why"; return 0; }
  [[ -f "$(egress_dropin)" && "$(jq -r '.egress' "$1" 2>/dev/null)" != false ]] || return 0
  crt="$(egress_ca)"
  want="$([[ -f "$crt" ]] && ca_fingerprint "$crt")" || want=''
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] ||
    { printf 'refused\tegress credentials are on but the host CA %s cannot be read' "$crt"; return 0; }
  got="$(jq -r '.egress_ca_sha256 | strings' "$2" 2>/dev/null)" || got=''
  [[ "$got" == "sha256:$want" ]] ||
    printf "incompatible\tthe snapshot does not trust this host's egress CA (its egress_ca_sha256 %s, this host's sha256:%s): it runs here only once rebuilt against an egress CA the hosts share" "${got:-none}" "$want"
}

copy_builds() {
  local b w snap size hex dist tmp name dest dir inplace free need rc why bin="${SBX_WORKER_BIN:-/usr/local/libexec/sbx/microvm-worker}" copied=0
  local -a PROBE_ENV
  while IFS=$'\t' read -r b w snap size; do
    [[ "$b" != '!' ]] || { error 'a copy entry is not an object'; continue; }
    [[ -n "${SBX_SHARED:-}" ]] || { error "copy of build $b skipped: SBX_SHARED is not set on this host"; continue; }
    [[ "$b" =~ $DIGEST_RE && "$w" =~ $WORKER_RE && "$snap" =~ $COPY_RE && "$size" =~ ^[1-9][0-9]{0,15}$ ]] ||
      { error 'a copy entry is malformed'; continue; }
    hex="${b#sha256:}" dist="$SBX_SHARED/dist/$snap" dest="$SBX_SRV/snapshots/$snap" tmp="$SBX_SRV/snapshots/.copy-$snap"
    # A repeat: held already, or copied in this run.
    ! held_build "$b" || continue
    [[ ! -e "$SBX_SRV/copying/$hex" ]] || continue
    # The snapshot directory there with no record (a record write that failed, an operator's copy):
    # probed in place, never held on its manifest alone.
    inplace=0
    if [[ -e "$dest" ]]; then
      if [[ ! -f "$dist/manifest.json" ]]; then
        error "copy of $snap: $dest is there with no record, and there is no dist copy to compare it with"
        continue
      elif ! { [[ -f "$dest/manifest.json" ]] && cmp -s -- "$dest/manifest.json" "$dist/manifest.json"; }; then
        copy_report "$b" refused "snapshot directory $snap is taken on this host by another manifest" || :
        continue
      fi
      inplace=1
    fi
    if ((copied)); then
      say "{\"agent\":\"waiting\",\"snapshot\":\"$snap\",\"why\":\"one copy a run: it waits for the next poll\"}"
      continue
    fi
    copied=1
    [[ -x "$bin" ]] || { copy_report "$b" refused "no worker binary at $bin (SBX_WORKER_BIN) to probe the copy with" || :; continue; }
    # An older build's flag parse would exit 2, read as hash_mismatch: tell it by the flag's name in
    # the binary (as install-host.sh tells SH_LEASE_TIMING support), before a multi-GiB copy.
    grep -qa -- '-probe-restore' "$bin" || { copy_report "$b" refused 'microvm-worker has no -probe-restore (upgrade the host)' || :; continue; }
    # What this host's install would refuse, before a multi-GiB copy (the dist copy's record and
    # manifest; checked again on the copied ones below). One not there fails the copy below.
    if [[ -f "$dist/template-record.json" && -f "$dist/manifest.json" ]]; then
      why="$(copy_guard "$dist/template-record.json" "$dist/manifest.json")"
      [[ -z "$why" ]] || { copy_report "$b" "${why%%$'\t'*}" "${why#*$'\t'}" || :; continue; }
    fi
    free="$(free_gb)" need=$(((size + 1073741823) / 1073741824))
    if ((!inplace)) && { [[ -z "$free" ]] || ((free - need < SBX_DISK_FLOOR_GB)); }; then
      copy_report "$b" disk "free disk ${free:-?} GB less the copy's $need GB is below the floor $SBX_DISK_FLOOR_GB GB" || :
      break
    fi
    # snapshots/ and templates/ too: template-build.sh makes them, and a host that never built
    # anything (the copy's usual target) has neither.
    { mkdir -p -- "$SBX_SRV/copying" "$SBX_SRV/snapshots" "$SBX_SRV/templates" &&
      { printf '%s\n' "$snap"; ((!inplace)) || echo in-place; } >"$SBX_SRV/copying/$hex"; } ||
      { error "copy of $snap: cannot write its copying marker"; continue; }
    rm -f -- "$WORK/copy-record.json" "$WORK/copy-record.name"
    if ((inplace)); then
      dir="$dest"
      if ! { cp -- "$dist/template-record.json" "$WORK/copy-record.json" && cp -- "$dist/template-record.name" "$WORK/copy-record.name"; } >"$WORK/copy.log" 2>&1; then
        copy_fail "$b" "$snap" copy_failed "the dist copy's record could not be read: $(tail -n 1 "$WORK/copy.log")" || :
        continue
      fi
    else
      dir="$tmp"
      if ! { [[ -f "$dist/manifest.json" ]] && cp -a -- "$dist" "$tmp" &&
        mv -- "$tmp/template-record.json" "$WORK/copy-record.json" && mv -- "$tmp/template-record.name" "$WORK/copy-record.name"; } \
        >"$WORK/copy.log" 2>&1; then
        copy_fail "$b" "$snap" copy_failed "the copy from the shared dist failed: $(tail -n 1 "$WORK/copy.log")" || :
        continue
      fi
    fi
    # The dist copy unpublished or replaced while it was copied: what is here is not whole.
    if ! cmp -s -- "$dist/manifest.json" "$dir/manifest.json"; then
      copy_fail "$b" "$snap" copy_failed "the dist copy of $snap went or changed during the copy" || :
      continue
    fi
    # The name comes from shared storage: checked before any use of it.
    name="$(head -n 1 "$WORK/copy-record.name")" || name=''
    if ! copy_name "$name"; then
      copy_fail "$b" "$snap" hash_mismatch "the dist copy of $snap names its record with a name that is not a plain .json name" || :
      continue
    fi
    if [[ "$(jq -r '.hash | strings' "$dir/manifest.json" 2>/dev/null)" != "$b" ]] ||
      ! jq -e --arg b "$b" --arg s "$snap" --arg w "$w" '.schema == "moca-sbx-template/1" and .manifest_hash == $b and .snapshot == $s and .worker == $w' \
        "$WORK/copy-record.json" >/dev/null 2>&1; then
      copy_fail "$b" "$snap" hash_mismatch "the dist copy of $snap is not build $b's (its manifest hash, or its record's schema, hash, snapshot or worker)" || :
      continue
    fi
    why="$(copy_guard "$WORK/copy-record.json" "$dir/manifest.json")"
    if [[ -n "$why" ]]; then
      copy_fail "$b" "$snap" "${why%%$'\t'*}" "${why#*$'\t'}" || :
      continue
    fi
    if [[ -e "$SBX_SRV/templates/$name" ]]; then
      copy_fail "$b" "$snap" refused "template record $name is taken on this host by another build" || :
      continue
    fi
    probe_env
    rc=0
    env "${PROBE_ENV[@]}" "$bin" -probe-restore "$dir" </dev/null >/dev/null 2>"$WORK/probe.log" 7>&- || rc=$?
    why="$(tail -n 1 "$WORK/probe.log")"
    [[ -n "$why" ]] || why="microvm-worker -probe-restore exited $rc"
    # A snapshot in place that failed its probe is not held, and is left as it is: this agent did not
    # put it there (an operator's copy), and a probe exit 5 says nothing of its bytes.
    ((!inplace)) || why="probed in place, left as it is (remove $dest for a fresh copy): $why"
    ((rc == 4)) || rm -f -- "$SBX_SRV/copy-probe-failed/$hex"
    case "$rc" in
    0) ;;
    2) copy_fail "$b" "$snap" hash_mismatch "$why" || :; continue ;;
    3) copy_fail "$b" "$snap" incompatible "$why" || :; continue ;;
    6) copy_fail "$b" "$snap" refused "$why" || :; continue ;;
    4)
      if [[ -f "$SBX_SRV/copy-probe-failed/$hex" ]]; then
        # Final once reported: the control plane lists it no more. A report that failed keeps the
        # marker, so the next probe exit 4 is incompatible too.
        ! copy_fail "$b" "$snap" incompatible "the probe failed twice in a row: $why" || rm -f -- "$SBX_SRV/copy-probe-failed/$hex"
      else
        { mkdir -p -- "$SBX_SRV/copy-probe-failed" && : >"$SBX_SRV/copy-probe-failed/$hex"; } ||
          error "copy of $snap: cannot write its probe-failed marker"
        copy_fail "$b" "$snap" copy_failed "$why" || :
      fi
      continue ;;
    *) copy_fail "$b" "$snap" copy_failed "$why" || :; continue ;;
    esac
    # Renamed, then synced (data and rename) before anything says it is there.
    if ((!inplace)) && ! dist_rename "$tmp" "$dest" >"$WORK/copy.log" 2>&1; then
      copy_fail "$b" "$snap" copy_failed "the rename onto snapshots/$snap failed: $(tail -n 1 "$WORK/copy.log")" || :
      continue
    fi
    sync -f "$dest" 2>/dev/null || sync || :
    # The verify under the final name seeds the workers' cache and proves the bytes still the probed
    # ones; any failure (1 unverified, 2 a cache setting) holds nothing.
    rc=0
    env "${PROBE_ENV[@]}" "SH_VERIFY_CACHE_DIR=$SBX_SRV/verify-cache" "$bin" -verify-snapshot "$dest" </dev/null >/dev/null 2>"$WORK/probe.log" 7>&- || rc=$?
    if ((rc != 0)); then
      why="-verify-snapshot under its final name exited $rc: $(tail -n 1 "$WORK/probe.log")"
      if ((inplace)); then
        why="probed in place, left as it is (remove $dest for a fresh copy): $why"
      else
        rm -rf -- "$dest" || error "copy of $snap: cannot remove $dest after its failed verify"
      fi
      copy_fail "$b" "$snap" hash_mismatch "$why" || :
      continue
    fi
    if ! { cp -a -- "$WORK/copy-record.json" "$SBX_SRV/templates/$name.tmp" &&
      mv -f -- "$SBX_SRV/templates/$name.tmp" "$SBX_SRV/templates/$name"; } >"$WORK/copy.log" 2>&1; then
      # Nothing half-held: the snapshot goes with the record that could not be written (one in place
      # is left as it is). Reported copy_failed, so the copy is retried after its backoff, not copied
      # again at the next poll.
      rm -rf -- "$SBX_SRV/templates/$name.tmp" || error "copy of $snap: cannot remove its record's temp file"
      ((inplace)) || rm -rf -- "$dest" || error "copy of $snap: cannot remove $dest after its failed record"
      copy_fail "$b" "$snap" copy_failed "its template record could not be written: $(tail -n 1 "$WORK/copy.log")" || :
      continue
    fi
    sync -f "$SBX_SRV/templates" 2>/dev/null || sync || :
    rm -f -- "$SBX_SRV/copying/$hex" "$SBX_SRV/copy-probe-failed/$hex"
    say "{\"agent\":\"copied\",\"snapshot\":\"$snap\",\"buildId\":\"$b\"$( ((inplace)) && printf ',"why":"probed in place"')}"
  done < <(jq -r '.copy[] | if type == "object" then [(.buildId | tostring), (.worker | tostring), (.snapshot | tostring), (.sizeBytes | tostring)] else ["!", "", "", ""] end | @tsv' <<<"$1")
}

# The egress post, with curl's status rather than -f's failure, so a 400 can be told from a 503: the
# HTTP status on stdout (000: no answer), the answer's body in ANSWER_FILE. The token is in the header
# file, as for api(); neither the body nor the token is printed.
egress_api() { # egress_api BODY_FILE ANSWER_FILE
  local ca=()
  [[ -z "${SBX_API_CA_FILE:-}" ]] || ca=(--cacert "$SBX_API_CA_FILE")
  curl -sS --max-time 60 --proto =https ${ca[@]+"${ca[@]}"} -H "@$HDR" -H 'Content-Type: application/json' \
    -X POST --data-binary "@$1" -o "$2" -w '%{http_code}' "$SBX_API_URL/v1/hosts/$SBX_HOST_ID/egress"
}

# Moves the cursor (and the position mark) past the batch in FILE.
egress_advance() { # egress_advance BATCH_FILE
  (umask 077 && jq -j .cursor "$1" >"$SBX_SRV/egress.cursor.tmp") && mv -f "$SBX_SRV/egress.cursor.tmp" "$SBX_SRV/egress.cursor"
  [[ ! -f "$SBX_SRV/egress.pending.mark" ]] || mv -f "$SBX_SRV/egress.pending.mark" "$SBX_SRV/egress.mark"
}

# Posts the pending batch; on success records its cursor and drops it. A 400 invalid_request or
# invalid_json moves it to egress.rejected/ and records its cursor (see the header). Fails, keeping
# both, otherwise (EG_CODE says how).
egress_post() {
  local pending="$SBX_SRV/egress.pending.json" out="$WORK/egress.answer" rej
  : >"$out"
  EG_CODE="$(egress_api "$pending" "$out" 2>/dev/null)" || EG_CODE=000
  case "$EG_CODE" in
  2??)
    jq -e '(.accepted | type) == "number"' "$out" >/dev/null 2>&1 || return 1
    EG_ACCEPTED=$((EG_ACCEPTED + $(jq -r .accepted "$out")))
    EG_REFUSED=$((EG_REFUSED + $(jq -r '.refused // 0' "$out")))
    egress_advance "$pending"
    rm -f "$pending"
    ;;
  400)
    jq -e '.error == "invalid_request" or .error == "invalid_json"' "$out" >/dev/null 2>&1 || return 1
    (umask 077 && mkdir -p "$SBX_SRV/egress.rejected") && chmod 0700 "$SBX_SRV/egress.rejected"
    rej="$SBX_SRV/egress.rejected/$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
    mv -f "$pending" "$rej" && chmod 0600 "$rej"
    egress_advance "$rej"
    EG_REJECTED=$((EG_REJECTED + 1))
    error "egress: the control plane refused a batch as malformed (400 $(jq -r .error "$out")); kept in $rej, the cursor moved past it"
    ;;
  *) return 1 ;;
  esac
}

# Selects the batch to post from the journal entries in ENTRIES into egress.pending.json.all:
# {cursor, events, oversized} and the local counts notOurs and unreadable. MARK_BOOT and MARK_MONO
# are the position mark (entries of that boot at or before it were sent already).
egress_select() { # egress_select ENTRIES MARK_BOOT MARK_MONO
  # Each entry's MESSAGE is a proxy event when it is a JSON object from moca-egress; others are skipped.
  # A MESSAGE that is not text (journalctl prints bytes that are not UTF-8 as an array of numbers)
  # cannot be read for its sid: it is counted (unreadable) and said in an error line, never silent.
  # An event over 8 KiB (a guest's long path) is not sent; its sid is, as `oversized`, and the
  # control plane counts it as dropped in that sandbox's log. No field is added, removed or changed:
  # the values are kept, not the bytes, as jq decodes each MESSAGE and writes it out again (Go's
  # `\u003c` comes out as `<`); the control plane hashes its own serialization, so no digest changes.
  # Only this host's sandboxes' events, and the proxy's audit_dropped reports (no sid); `notOurs`
  # counts the others, which stay on the host (it is read aside, and never posted).
  (umask 077 && jq -cs --arg b "$2" --argjson m "$3" --slurpfile s "$WORK/egress.sids" '(last | .__CURSOR) as $c
      | [.[] | select(._BOOT_ID != $b or ((.__MONOTONIC_TIMESTAMP // "0") | tonumber) > $m)]
      | [.[] | .MESSAGE | strings | (try fromjson catch null) | objects | select(.via == "moca-egress")] as $every
      | [$every[] | select((.decision == "audit_dropped" and ((.sid // "") == "")) or (.sid as $x | $s[0] | index([$x]) != null))] as $all
      | {cursor: $c, notOurs: (($every | length) - ($all | length)),
         unreadable: ([.[] | select(.MESSAGE != null and (.MESSAGE | type) != "string")] | length),
         events: [$all[] | select((tojson | utf8bytelength) <= 8192)],
         oversized: [$all[] | select((tojson | utf8bytelength) > 8192) | (.sid // "" | tostring | .[0:128])]}' \
    "$1" >"$SBX_SRV/egress.pending.json.all")
}

# Reads the wanted state again and adds its egressSids to the list (a union: a sid the first read
# named is kept). Fails, changing nothing, when the read or its egressSids fails.
egress_sids_refresh() {
  local fresh="$WORK/wanted.fresh"
  (umask 077 && api GET "/v1/hosts/$SBX_HOST_ID/wanted" >"$fresh") || return 1
  jq -e '.egressSids | type == "array" and all(type == "string")' "$fresh" >/dev/null 2>&1 || return 1
  (umask 077 && jq -cs '.[0] + .[1].egressSids | unique' "$WORK/egress.sids" "$fresh" >"$WORK/egress.sids.tmp") &&
    mv -f "$WORK/egress.sids.tmp" "$WORK/egress.sids"
}

# True when egress.cursor names an entry of moca-egress's journal: journalctl --cursor starts AT it,
# so the first entry it prints carries that very cursor. A cursor it cannot parse fails; one whose
# entry is gone (vacuumed, or another machine's) starts elsewhere, at the nearest entry or by time.
# Fails 2, not 1, when the check was stopped (jctl's bound, or a signal) before it named the entry:
# that says nothing of the cursor, which is kept (never called stale) and checked again next run.
egress_cursor_ok() {
  local c first rc
  c="$(<"$SBX_SRV/egress.cursor")"
  first="$({ jctl -u moca-egress.service -o json --all --no-pager --cursor "$c" 2>/dev/null && echo 0 >"$WORK/egress.crc" ||
    echo "$?" >"$WORK/egress.crc"; } | head -n 1 | jq -r '.__CURSOR // empty' 2>/dev/null)" || first=''
  rc="$(<"$WORK/egress.crc")"
  if jctl_stopped "$rc"; then
    if [[ "$first" != "$c" ]]; then
      error "egress: the journal cursor check was stopped before it named the entry (exit $rc; the bound is ${SBX_AGENT_JOURNAL_TIMEOUT_S:-60} s); the cursor kept, checked again next run"
      return 2
    fi
    error "egress: the journal cursor check went on past its entry and was stopped (exit $rc; the bound is ${SBX_AGENT_JOURNAL_TIMEOUT_S:-60} s); the cursor is good"
  fi
  [[ "$first" == "$c" ]]
}

# A stale cursor (see the header): kept aside, the step restarts from this boot, skipping what the
# position mark says was sent; without a mark, the re-send is an error line of its own.
egress_stale() {
  mv -f "$SBX_SRV/egress.cursor" "$SBX_SRV/egress.cursor.stale"
  error 'egress: the journal cursor is no longer valid; restarting from this boot (the old one is in egress.cursor.stale; entries rotated away before they were sent are lost)'
  if [[ -s "$SBX_SRV/egress.mark" ]]; then
    (umask 077 && : >"$SBX_SRV/egress.catchup")
  else
    error 'egress: no position mark: entries of this boot already sent are sent again, and the control plane stores them twice'
  fi
}

# The egress step (see the header). Reads the journal only; never acts on moca-egress.
egress() {
  systemctl is-active --quiet moca-egress.service 2>/dev/null || return 0
  EGRESS=on
  command -v journalctl >/dev/null || { error 'egress: no journalctl on PATH'; return; }
  exec 8>"$SBX_SRV/.egress.lock"
  flock -n 8 || { say '{"agent":"skipped","why":"another run is shipping egress events"}'; return 0; }
  local pending="$SBX_SRV/egress.pending.json" n i pos entries started=$SECONDS sids="$WORK/egress.sids"
  # This host's sandboxes' workspace keys (see the header). activation() kept the wanted state; a run
  # whose activation skipped for the lock reads it here, once.
  if [[ ! -s "$WORK/wanted.json" ]]; then
    (umask 077 && api GET "/v1/hosts/$SBX_HOST_ID/wanted" >"$WORK/wanted.json") || { error 'egress: wanted state unreadable; nothing sent'; exec 8>&-; return; }
  fi
  if ! jq -e '.egressSids | type == "array" and all(type == "string")' "$WORK/wanted.json" >/dev/null 2>&1; then
    error 'egress: the wanted state has no egressSids (a control plane older than openapi 1.14.0); nothing sent, the cursor kept'
    exec 8>&-
    return
  fi
  (umask 077 && jq -c '.egressSids' "$WORK/wanted.json" >"$sids")
  if [[ -f "$pending" ]]; then
    egress_post || { error "egress post failed: the cursor stays, the next run retries (HTTP $EG_CODE)"; exec 8>&-; return; }
  fi
  local rc mb mm skipped n_bad
  # A cursor whose entry is gone is not an error to journalctl (see the header): checked here first.
  if [[ -s "$SBX_SRV/egress.cursor" ]]; then
    rc=0; egress_cursor_ok || rc=$?
    if ((rc == 2)); then exec 8>&-; return; fi
    ((rc == 0)) || egress_stale
  fi
  for ((i = 0; i < EGRESS_BATCHES; i++)); do
    if ((SECONDS - started >= EGRESS_BUDGET_S)); then
      say "{\"agent\":\"skipped\",\"why\":\"egress: the ${EGRESS_BUDGET_S} s budget is spent; the next run goes on\"}"
      break
    fi
    pos=(-b)
    [[ ! -s "$SBX_SRV/egress.cursor" ]] || pos=(--after-cursor "$(<"$SBX_SRV/egress.cursor")")
    entries="$WORK/egress.entries"
    # journalctl's own exit status, written aside: the pipe's is head's, and head stopping early is a
    # SIGPIPE (141) for a full batch, not a failure. (A && B || C keeps set -e out of the subshell.)
    # --all: without it, journalctl prints a field over 4096 bytes as null, so an event of 4-8 KiB
    # would be passed over unsent and uncounted.
    { jctl -u moca-egress.service -o json --all --no-pager "${pos[@]}" 2>"$WORK/egress.jerr" && echo 0 >"$WORK/egress.jrc" ||
      echo "$?" >"$WORK/egress.jrc"; } | head -n "$EGRESS_BATCH" >"$entries" || true
    rc="$(<"$WORK/egress.jrc")"
    n="$(wc -l <"$entries" | tr -d ' ')"
    # Stopped (jctl's bound, or a signal): a full batch is whole (head took it all; only the read past
    # it was cut); a short one may end in a cut entry, so it is not used, and the next run reads it again.
    if jctl_stopped "$rc"; then
      if ((n < EGRESS_BATCH)); then
        error "egress: the journal read was stopped before its batch (exit $rc; the bound is ${SBX_AGENT_JOURNAL_TIMEOUT_S:-60} s); nothing taken from it, the cursor kept"
        break
      fi
      error "egress: the journal read went on past its batch and was stopped (exit $rc; the bound is ${SBX_AGENT_JOURNAL_TIMEOUT_S:-60} s); the batch is used"
      rc=0
    fi
    if ((n == 0)) && [[ "$rc" != 0 && "$rc" != 141 ]]; then
      if [[ "${pos[0]}" == --after-cursor ]]; then
        egress_stale
        continue
      fi
      error "egress: journalctl exited $rc"
      break
    fi
    ((n > 0)) || break
    EG_READ=$((EG_READ + n))
    # The position mark: the last sent entry's boot and monotonic time. An entry of that boot at or
    # before it was sent already (a restart from this boot re-reads it), so it is skipped.
    mb='' mm=-1
    if [[ -f "$SBX_SRV/egress.catchup" && -s "$SBX_SRV/egress.mark" ]]; then read -r mb mm <"$SBX_SRV/egress.mark" || true; fi
    [[ "$mm" =~ ^[0-9]+$ ]] || { mb='' mm=-1; }
    # A sid not in the list may be a sandbox created after the list was read (activation()'s GET
    # comes before this journal read): then the list is read again, now, after the read, and the
    # batch selected again with both lists, so a new sandbox's first events are never passed over.
    egress_select "$entries" "$mb" "$mm" ||
      { rm -f "$pending.all"; error 'egress: the journal batch did not parse'; break; }
    if [[ "$(jq .notOurs "$pending.all")" != 0 ]]; then
      if ! egress_sids_refresh; then
        rm -f "$pending.all"; error 'egress: the wanted state unreadable after the journal read; nothing sent, the cursor kept'; break
      fi
      egress_select "$entries" "$mb" "$mm" ||
        { rm -f "$pending.all"; error 'egress: the journal batch did not parse'; break; }
    fi
    (umask 077 && jq -c 'del(.notOurs, .unreadable)' "$pending.all" >"$pending") ||
      { rm -f "$pending" "$pending.all"; error 'egress: the journal batch did not parse'; break; }
    EG_NOT_OURS=$((EG_NOT_OURS + $(jq .notOurs "$pending.all")))
    n_bad="$(jq .unreadable "$pending.all")"
    ((n_bad == 0)) || error "egress: $n_bad journal entries of moca-egress have a MESSAGE that is not text; not sent"
    rm -f "$pending.all"
    # The skipped count, and the mark after this batch (never moved back within a boot).
    # '|'-joined: with tabs, read would collapse an empty boot id and shift the fields.
    IFS='|' read -r skipped mb mm < <(jq -rs --arg b "$mb" --argjson m "$mm" '
        ([.[] | select(._BOOT_ID == $b and ((.__MONOTONIC_TIMESTAMP // "0") | tonumber) <= $m)] | length) as $s
        | (last | [._BOOT_ID // "", ((.__MONOTONIC_TIMESTAMP // "0") | tonumber)]) as $l
        | [$s] + (if $l[0] == $b and $l[1] <= $m then [$b, $m] else $l end) | map(tostring) | join("|")' "$entries")
    EG_SKIPPED=$((EG_SKIPPED + skipped))
    # Caught up once the batch holds an entry past the mark.
    ((skipped == n)) || rm -f "$SBX_SRV/egress.catchup"
    [[ -z "$mb" ]] || (umask 077 && printf '%s %s\n' "$mb" "$mm" >"$SBX_SRV/egress.pending.mark")
    if [[ "$(jq '(.events | length) + (.oversized | length)' "$pending")" == 0 ]]; then
      egress_advance "$pending"
      rm -f "$pending"
    else
      egress_post || { error "egress post failed: the cursor stays, the next run retries (HTTP $EG_CODE)"; break; }
    fi
    ((n == EGRESS_BATCH)) || break
  done
  exec 8>&-
}

summary() { # summary [MORE]: MORE follows "errors" in the line (the egress counts)
  say "{\"agent\":\"summary\",\"claimed\":$CLAIMED,\"built\":$BUILT,\"failed\":$FAILED,\"started\":$STARTED,\"stopped\":$STOPPED,\"removed\":$REMOVED,\"errors\":$ERRORS,\"installed\":$INSTALLED,\"preempted\":$PREEMPTED${1:-}$MEM_SUMMARY$START_SUMMARY$GRACE_SUMMARY$SHARED_SUMMARY$( ((DRAINED == 0)) || printf ',"drained":%d' "$DRAINED")}"
}

# load_env_file FILE: its KEY=VALUE lines into the environment, as systemd's EnvironmentFile reads them
# (comments and other lines skipped), never sourcing it. One the caller exported wins (CALLER_ENV);
# the file's value beats this script's own defaults, as it does in the unit. For --check.
load_env_file() {
  local line k
  [[ -r "$1" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    k="${BASH_REMATCH[1]}"
    [[ "$CALLER_ENV" == *" $k "* ]] || export "$k=${BASH_REMATCH[2]}"
  done <"$1"
}

# check_shared_root: --check's shared root lines, with SBX_SHARED (plan 4b D11): its state, from
# sbx-shared-root.sh status (it writes nothing), and how a recovery remounts it.
check_shared_root() {
  local sc="$SBX_SHARED_ROOT_SCRIPT" out st since reason ms="${SBX_MOUNT_SCRIPT:-/usr/local/libexec/sbx-mount-ceph.sh}" mo mp
  if [[ ! -x "$sc" ]]; then
    check_fail "shared root: no sbx-shared-root.sh at $sc (SBX_SHARED_ROOT_SCRIPT; install-host.sh --host-agent installs it): no check opens the gate, so no shared worker ever starts"
  else
    out="$(env SBX_SHARED="$SBX_SHARED" "$sc" status </dev/null 2>/dev/null)" || out=''
    st="$(jq -r '.state | strings' <<<"$out" 2>/dev/null)" || st=''
    since="$(jq -r '.since | numbers' <<<"$out" 2>/dev/null)" || since=''
    reason="$(jq -r '.reason // "" | strings' <<<"$out" 2>/dev/null)" || reason=''
    case "$st" in
    ok) check_ok "shared root: ok since $since: the gate is open, shared workers start" ;;
    unknown) check_warn "shared root: no state yet: the first wanted run's check opens the gate once $SBX_SHARED is mounted and probes healthy; shared workers start after it" ;;
    recovering) check_warn "shared root: recovering since $since ($reason): shared workers start once it is ok" ;;
    unreachable) check_warn "shared root: unreachable since $since ($reason): shared workers stay stopped until a check finds it mounted and healthy" ;;
    stale) check_fail "shared root: stale since $since ($reason): a process outlived the cut; shared workers stay stopped until a reboot" ;;
    *) check_fail "shared root: $sc status printed '$(printf '%s' "$out" | tr '\n' ' ' | cut -c 1-200)', not a state" ;;
    esac
  fi
  if [[ -e "$ms" || -L "$ms" ]]; then
    # Recovery's rule (shared-root.sh's mount_root): it runs the script only so.
    mo="$(stat -c '%a %u' "$ms" 2>/dev/null || stat -f '%Lp %u' "$ms")"
    if [[ -L "$ms" || ! -f "$ms" || ! -x "$ms" || "${mo#* }" != "$(id -u)" || ! "${mo% *}" =~ ^[0-7]*[0145][0145]$ ]]; then
      check_fail "shared root mount: the provisioner's script $ms (mode ${mo% *}, owner uid ${mo#* }) is not run by a recovery: it must be an executable file owned by the running user, writable by no one else and not a symlink"
    else
      check_ok "shared root mount: the provisioner's script $ms (mode ${mo% *}, owner uid ${mo#* }), run first by a recovery"
    fi
  elif [[ -n "${SBX_SHARED_FSTAB:-}" ]]; then
    mp="$(awk '!/^[[:space:]]*(#|$)/ { print $2; exit }' "$SBX_SHARED_FSTAB")"
    check_ok "shared root mount: SBX_SHARED_FSTAB $SBX_SHARED_FSTAB (mode 0600, owner uid $(id -u), mount point $mp, ceph): a recovery mounts it with noshare"
  else
    check_warn "shared root mount: no mount script ($ms) and no SBX_SHARED_FSTAB: a recovery cuts and waits, then reports unreachable (no_mount_config); remount it by hand, then run $sc check"
  fi
  # The stopped-worker watch (plan 4c D11): without it the inventory's fence has no stopWatchS.
  if systemctl is-active --quiet "$SHARED_WATCH_UNIT" 2>/dev/null; then
    if watch_beat; then
      check_ok "stopped-worker watch: $SHARED_WATCH_UNIT is active and its heartbeat fresh: the inventory's fence reports stopWatchS"
    else
      check_fail "stopped-worker watch: $SHARED_WATCH_UNIT is active but $BEAT_WHY: the inventory's fence leaves stopWatchS out, so no build moves anywhere (failover off); restart it (journalctl -u sbx-shared-watch -o cat)"
    fi
  else
    check_fail "stopped-worker watch: $SHARED_WATCH_UNIT is not active: the inventory's fence leaves stopWatchS out, so the control plane reads the fence incomplete and moves no build anywhere (failover off); install-host.sh --host-agent starts it (journalctl -u sbx-shared-watch -o cat says why it stopped)"
  fi
  # Every shared worker behind its start gate (install-host.sh's drop-in; an install before plan 4b
  # wrote none, and install-host.sh --host-agent adds it).
  local f w ungated=() gated=()
  for f in "$SBX_ENV_DIR"/workers/*.env; do
    [[ -f "$f" ]] || continue
    w="${f##*/}"; w="${w%.env}"
    [[ "$w" =~ $WORKER_RE ]] || continue
    shared_worker "$w" || continue
    if [[ -f "$SBX_UNIT_DIR/sbx-worker@$w.service.d/shared.conf" ]]; then gated+=("$w"); else ungated+=("$w"); fi
  done
  if ((${#ungated[@]} > 0)); then
    check_fail "shared root gate: shared worker(s) ${ungated[*]} have no start gate drop-in (sbx-worker@<id>.service.d/shared.conf): they start whatever the shared root's state, and systemd restarts them after a fence; run install-host.sh --host-agent again (it adds it), or install them again"
  elif ((${#gated[@]} > 0)); then
    check_ok "shared root gate: every shared worker (${gated[*]}) has its start gate drop-in"
  fi
}

CHECK_FAILS=0
check_ok() { say "ok    $*"; }
check_warn() { say "warn  $*"; }
check_fail() { say "FAIL  $*"; CHECK_FAILS=$((CHECK_FAILS + 1)); }

# check_host: --check (see the header). Every line is ok, warn or FAIL; the last says ready or not.
check_host() {
  local env="${SBX_ENV_DIR:-/etc/sbx}/host-agent.env" kvm msg t missing=() code free
  load_env_file "$env"
  : "${SBX_SRV:=/srv/sbx}"
  # What the units set (sbx-host-agent.service): host-agent.env overrides each, as it does there.
  : "${SBX_TEMPLATE_BUILD:=$SBX_SRV/src/deploy/sbx/template-onboarding/template-build.sh}"
  : "${SBX_INSTALL_HOST:=$SBX_SRV/src/deploy/sbx/install-host.sh}"
  : "${REGISTRY_AUTH_FILE:=/run/containers/0/auth.json}"
  kvm="${SBX_KVM_DEV:-/dev/kvm}"
  if [[ -e "$kvm" ]]; then check_ok "kvm: $kvm"; else check_fail "kvm: no $kvm (a build boots its snapshot in a microVM)"; fi
  # The units' PATH, not the caller's: run by hand from a shell whose PATH has /usr/local/go/bin, say,
  # a go only there would pass here and fail every build. SBX_UNIT_PATH as install-host.sh's.
  local unit_path="${SBX_UNIT_PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"
  for t in podman go firecracker jailer; do PATH="$unit_path" command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
  if ((${#missing[@]} == 0)); then
    check_ok "tools: podman, go, firecracker and jailer on the units' PATH ($unit_path)"
  else
    check_fail "tools: ${missing[*]} not on the units' PATH ($unit_path, systemd's default): link each into /usr/local/bin"
  fi
  if ! msg="$( (check_settings) 2>&1 >/dev/null)"; then
    check_fail "settings: ${msg#sbx-host-agent: } ($env)"
    say "not ready: $CHECK_FAILS check(s) failed; the rest need the settings first"
    return 1
  fi
  check_settings
  check_ok "settings: $env (host $SBX_HOST_ID)"
  [[ -z "${SBX_SHARED:-}" ]] || check_shared_root
  WORK="$(umask 077 && mktemp -d)"
  HDR="$WORK/hdr"
  # shellcheck disable=SC2064 # expand now: the trap must remove exactly this directory
  trap "rm -rf '$WORK'" EXIT
  (umask 077 && printf 'Authorization: Bearer %s\n' "$(<"$SBX_HOST_TOKEN_FILE")" >"$HDR")
  code="$(api_status GET "/v1/hosts/$SBX_HOST_ID/blobs/sha256:$(printf '0%.0s' {1..64})" '' "$WORK/blob")"
  case "$code" in
  200 | 404) check_ok "control plane: $SBX_API_URL answers and accepts this host's token" ;;
  401 | 403) check_fail "control plane: $SBX_API_URL refused this host's token (HTTP $code): copy host-agent.token from setup.sh's host bundle again; the host must be in SBX_TEMPLATE_HOSTS" ;;
  000) check_fail "control plane: cannot reach $SBX_API_URL (the network, DNS, or SBX_API_CA_FILE for a self-signed certificate)" ;;
  *) check_fail "control plane: $SBX_API_URL answered HTTP $code" ;;
  esac
  free="$(free_gb)"
  if [[ -n "$free" ]] && ((free >= SBX_DISK_FLOOR_GB)); then
    check_ok "disk: $free GB free on $SBX_SRV (floor $SBX_DISK_FLOOR_GB GB)"
  else
    check_warn "disk: ${free:-?} GB free on $SBX_SRV, below the floor $SBX_DISK_FLOOR_GB GB: no build is claimed until there is room"
  fi
  if [[ -n "${SBX_REGISTRY:-}" ]]; then
    if registry_logged_in; then check_ok "registry: a login for $SBX_REGISTRY in $REGISTRY_AUTH_FILE"
    else check_warn "registry: no login for $SBX_REGISTRY in $REGISTRY_AUTH_FILE: no build is claimed until one (podman login --authfile $REGISTRY_AUTH_FILE $SBX_REGISTRY)"; fi
    if [[ "$SBX_AGENT_REPORT_REGISTRY" == 1 ]]; then check_ok 'registry hash: reported in the inventory (registrySha256): an image written with its host is recognized as its own'
    else check_ok 'registry hash: not reported (SBX_AGENT_REPORT_REGISTRY=0): an image written with its host is refused (write it without the host)'; fi
  fi
  if [[ "$SBX_AGENT_PREEMPT" == 1 ]]; then check_ok 'preemption: on (limits.preempt true): the control plane may ask this host to stop idle personal workers for a system-wide build'
  else check_ok 'preemption: off (SBX_AGENT_PREEMPT=0, limits.preempt false): this host is never asked to stop a worker, and refuses an ask'; fi
  if [[ "$SBX_AGENT_RENEW" == 1 ]]; then check_ok 'token renewal: on: agent-installed workers have their tokens renewed at half life, whatever SBX_AGENT_INSTALL says'
  else check_ok 'token renewal: off (SBX_AGENT_RENEW=0): no worker token is renewed; each agent-installed worker is refused at its first attach after its token expires'; fi
  if ((SBX_AGENT_WANTED_WAIT_S > 0)); then check_ok "wanted state: long-polled (SBX_AGENT_WANTED_WAIT_S=$SBX_AGENT_WANTED_WAIT_S, for ${SBX_AGENT_WANTED_LOOP_S}s per run): an activation is applied when the control plane answers, not at the next tick"
  else check_ok 'wanted state: read on the timer (every 15 s; SBX_AGENT_WANTED_WAIT_S=0)'; fi
  # The journal reads' two safeguards (jctl): either missing leaves the other.
  if ! command -v timeout >/dev/null; then check_warn 'journal reads: no timeout on PATH: a journal read is not bounded (SBX_AGENT_JOURNAL_TIMEOUT_S has no effect)'
  elif ! env --default-signal=PIPE true >/dev/null 2>&1; then check_warn "journal reads: this env has no --default-signal (GNU coreutils 8.31+): with SIGPIPE ignored, a read ends only at its bound (${SBX_AGENT_JOURNAL_TIMEOUT_S} s)"
  else check_ok "journal reads: SIGPIPE at its default for journalctl, each read bounded at ${SBX_AGENT_JOURNAL_TIMEOUT_S} s"; fi
  if [[ "$SBX_AGENT_INSTALL" == 1 ]]; then
    local wbin="${SBX_WORKER_BIN:-/usr/local/libexec/sbx/microvm-worker}" egress="${SBX_BIN_DIR:-/usr/local/bin}/moca-egress"
    if [[ -x "$SBX_INSTALL_HOST" ]]; then check_ok "auto-install: $SBX_INSTALL_HOST"; else check_fail "auto-install: no install-host.sh at $SBX_INSTALL_HOST"; fi
    if [[ -x "$wbin" ]]; then check_ok "auto-install: worker binary $wbin"; else check_fail "auto-install: no worker binary at $wbin (SBX_WORKER_BIN)"; fi
    if [[ -x "$egress" ]]; then check_ok "auto-install: $egress"; else check_warn "auto-install: no $egress: workers of templates with egress can't be installed"; fi
  elif [[ -f "$SBX_AGENT_BUNDLE/worker-defaults.env" ]]; then
    # setup.sh writes worker-defaults.env into a host bundle only with auto-install on, and
    # install-host.sh --host-agent removes it with a bundle that has none: here with
    # SBX_AGENT_INSTALL=0, the bundle was copied without its env line. A warning, not a failure.
    check_warn "auto-install: the bundle is for auto-install on ($SBX_AGENT_BUNDLE/worker-defaults.env), but SBX_AGENT_INSTALL=0: this host installs no worker and its new builds are rejected (W.id)"
  fi
  # The build VMs' memory bound (#1320): the setting, then whether this host can set the bound at
  # all, so an operator can run --check before an upgrade to the bundle's required. What a build
  # needs: cgroup v2 with the memory controller, and a delegated scope in sbx.slice, the path
  # build-snapshot.sh takes under systemd (its default BUILD_VM_PARENT_CGROUP). The probe is NOT read
  # only and needs root: it starts and ends a trial scope (`true`), as each build does first, and on
  # a host with no worker yet it leaves an empty transient sbx.slice, which the first worker install
  # takes over. Not root, the probe is skipped (a warning, never a failure: a user's systemd-run would
  # test the wrong manager, or ask for a password). The probe is bounded at 10 s, as jctl's reads are
  # (timeout: exit 124, or 137 if TERM did not end it within 5 s; with no timeout on PATH, unbounded).
  local bound="${BUILD_VM_MEMORY_BOUND:-}" cg="${SBX_SYS_ROOT%/}/sys/fs/cgroup/cgroup.controllers" why='' err rc
  local -a pre=()
  ! command -v timeout >/dev/null || pre=(timeout -k 5 10)
  if [[ "$bound" == required ]]; then
    check_ok "build memory bound: BUILD_VM_MEMORY_BOUND=required ($env): a build whose VMs cannot be bounded fails (bound_refused)"
  else
    check_warn "build memory bound: BUILD_VM_MEMORY_BOUND=${bound:-unset (auto)} ($env): a build whose VMs cannot be bounded runs them unbounded; setup.sh's bundle sets required"
  fi
  if ! grep -qw memory "$cg" 2>/dev/null; then
    why="no cgroup v2 with the memory controller ($cg)"
  elif ! command -v systemd-run >/dev/null; then
    why='no systemd-run on PATH'
  elif [[ "${SBX_CHECK_EUID:-$(id -u)}" != 0 ]]; then
    why=skip
  else
    rc=0
    err="$(${pre[@]+"${pre[@]}"} systemd-run --scope --slice=sbx.slice -p Delegate=yes -p MemoryAccounting=yes --quiet -- true 2>&1)" || rc=$?
    if ((rc == 124 || rc == 137)) && ((${#pre[@]} > 0)); then
      why='the trial scope did not start within 10 s (systemd-run --scope in sbx.slice)'
    elif ((rc != 0)); then
      why="systemd-run cannot start a delegated scope in sbx.slice: $(printf '%s' "${err:-no message}" | tr '\n' ' ')"
    fi
  fi
  if [[ "$why" == skip ]]; then
    check_warn 'build memory bound: run --check as root to test the delegated scope (the trial scope in sbx.slice was skipped)'
  elif [[ -z "$why" ]]; then
    check_ok 'build memory bound: this host can bound its builds (cgroup v2 with the memory controller, a delegated scope in sbx.slice)'
  elif [[ "$bound" == required ]]; then
    check_fail "build memory bound: this host cannot bound its builds: $why; at BUILD_VM_MEMORY_BOUND=required every build fails (bound_refused)"
  else
    check_warn "build memory bound: this host cannot bound its builds: $why; its build VMs run unbounded, and at BUILD_VM_MEMORY_BOUND=required every build would fail"
  fi
  if systemctl is-active --quiet sbx-host-agent.timer && systemctl is-active --quiet sbx-host-agent-wanted.timer; then
    check_ok 'timers: sbx-host-agent.timer and sbx-host-agent-wanted.timer run'
  else
    check_warn 'timers: sbx-host-agent.timer or sbx-host-agent-wanted.timer is not running (systemctl enable --now sbx-host-agent.timer sbx-host-agent-wanted.timer)'
  fi
  if ((CHECK_FAILS == 0)); then say 'ready: this host can claim template builds'; return 0; fi
  say "not ready: $CHECK_FAILS check(s) failed"
  return 1
}

# wanted_loop: the long-poll wanted pass (#1281, SBX_AGENT_WANTED_WAIT_S > 0), after the run's first
# activation and egress. A held read waits for the wanted state to leave the version just applied;
# its answer only wakes the loop: the inventory is reported and activation reads the state again
# under the lock and applies it, as a timer run does. Ends after SBX_AGENT_WANTED_LOOP_S, or at once
# (the timer then runs the next pass as before) when the control plane sends no version or a held
# read fails. Each held read logs one round line (#1315): its start (UTC), its length in seconds and
# its outcome, `answer` (the state changed), `time-up` (the hold ran out, the same version) or
# `failed`, with the HTTP status (000: no answer); a 504's error line names the likely cause.
wanted_loop() {
  local end v t0 rounds=0 why='' start=$SECONDS r0 rat code outcome got
  end=$(($(date +%s) + SBX_AGENT_WANTED_LOOP_S))
  # Each loop's start and end, so an activation that lands between two runs (the timer's gap) can
  # be told from one the loop applied.
  say "{\"agent\":\"wanted-loop\",\"event\":\"start\",\"wait\":$SBX_AGENT_WANTED_WAIT_S,\"for\":$SBX_AGENT_WANTED_LOOP_S}"
  while :; do
    t0=$SECONDS
    v="$(jq -r '.version // empty' "$WORK/wanted.json" 2>/dev/null)" || v=''
    if [[ ! "$v" =~ ^w1:[0-9a-f]{32}$ ]]; then
      say '{"agent":"wanted-wait","why":"the control plane sends no wanted version: polling on the timer"}'
      why='no version'; break
    fi
    (($(date +%s) < end)) || { why='loop time up'; break; }
    rat="$(date -u +%Y-%m-%dT%H:%M:%SZ)" r0=$SECONDS
    code="$(api_status GET "/v1/hosts/$SBX_HOST_ID/wanted?wait=$SBX_AGENT_WANTED_WAIT_S&since=$v" '' "$WORK/held.json")"
    if [[ "$code" == 2[0-9][0-9] ]]; then
      got="$(jq -r '.version // empty' "$WORK/held.json" 2>/dev/null)" || got=''
      if [[ "$got" == "$v" ]]; then outcome=time-up; else outcome=answer; fi
    else outcome=failed; fi
    say "{\"agent\":\"wanted-round\",\"start\":\"$rat\",\"after\":$((SECONDS - r0)),\"outcome\":\"$outcome\",\"status\":$((10#$code)),\"wait\":$SBX_AGENT_WANTED_WAIT_S}"
    if [[ "$outcome" == failed ]]; then
      # A 504 is a gateway's: the Route's (or a proxy's) timeout ran out before the control plane
      # answered, which it does within SBX_AGENT_WANTED_WAIT_S (#1315).
      if [[ "$code" == 504 ]]; then
        error "held wanted read failed with 504: the Route's (or a proxy's) timeout is likely below the hold (SBX_AGENT_WANTED_WAIT_S=$SBX_AGENT_WANTED_WAIT_S); raise that timeout above it or lower SBX_AGENT_WANTED_WAIT_S: polling on the timer"
      else
        error 'held wanted read failed: polling on the timer'
      fi
      why='held read failed'; break
    fi
    # At least a second between applies, whatever the answers: a state that keeps reading as
    # changed costs one apply a second at most, not a tight loop.
    ((SECONDS > t0)) || sleep 1
    inventory || { say '{"agent":"skipped","why":"control plane unreachable or refused the inventory"}'; why='inventory failed'; break; }
    activation
    egress
    rounds=$((rounds + 1))
  done
  say "{\"agent\":\"wanted-loop\",\"event\":\"end\",\"after\":$((SECONDS - start)),\"rounds\":$rounds,\"why\":\"$why\"}"
}

main() {
  [[ $# -eq 1 && ( "$1" == --once || "$1" == --wanted-only || "$1" == --check ) ]] ||
    { echo 'usage: host-agent.sh --once | --wanted-only | --check' >&2; exit 2; }
  local mode="$1"
  AGENT_MODE="$mode"
  command -v jq >/dev/null || refuse 'needs jq on PATH'
  if [[ "$mode" == --check ]]; then check_host; return; fi
  check_settings
  WORK="$(umask 077 && mktemp -d)"
  HDR="$WORK/hdr"
  # shellcheck disable=SC2064 # expand now: the trap must remove exactly this directory
  trap "rm -rf '$WORK'" EXIT
  (umask 077 && printf 'Authorization: Bearer %s\n' "$(<"$SBX_HOST_TOKEN_FILE")" >"$HDR")
  if ! inventory; then
    say '{"agent":"skipped","why":"control plane unreachable or refused the inventory"}'
    return 0
  fi
  if [[ "$mode" == --wanted-only ]]; then
    activation
    egress
    ((SBX_AGENT_WANTED_WAIT_S == 0)) || wanted_loop
    summary ",\"egress\":\"$EGRESS\",\"egressRead\":$EG_READ,\"egressAccepted\":$EG_ACCEPTED,\"egressRefused\":$EG_REFUSED,\"egressSkipped\":$EG_SKIPPED,\"egressRejected\":$EG_REJECTED,\"egressNotOurs\":$EG_NOT_OURS"
    return 0
  fi
  local free mig_early=0
  # A migration under way here (a state file: its old worker drained and stopped, waiting on its
  # move, or a move or a report to finish) takes its file step before the builds, so no build (up to
  # the unit's 2 h bound) holds its sandboxes' 503 (final review Minor 6); then not again after the
  # activation. With none, the step runs after the activation as before, where a drain that ended
  # in this run's activation moves at once.
  if compgen -G "$(mig_dir)/*.state" >/dev/null; then mig_early=1; migration; fi
  free="$(free_gb)"
  # A build pulls its image: claiming one with no registry login fails it at the pull and loses it.
  # With SBX_REGISTRY set, require a login for it in REGISTRY_AUTH_FILE first.
  if [[ -n "${SBX_REGISTRY:-}" ]] && ! registry_logged_in; then
    say '{"agent":"skipped","why":"no registry login for SBX_REGISTRY in REGISTRY_AUTH_FILE: log in before builds"}'
  elif [[ -z "$free" ]] || ((free < SBX_DISK_FLOOR_GB)); then
    say "{\"agent\":\"skipped\",\"why\":\"free disk ${free:-?} GB is below the floor $SBX_DISK_FLOOR_GB GB\"}"
  else
    printf '{"max":%d}' "$SBX_BUILD_CONCURRENCY" >"$WORK/claim.json"
    local jobs
    if jobs="$(api POST "/v1/hosts/$SBX_HOST_ID/builds/claim" "$WORK/claim.json")" && jq -e '.builds | type == "array"' >/dev/null 2>&1 <<<"$jobs"; then
      while IFS= read -r job; do build_one "$job"; done < <(jq -c '.builds[]' <<<"$jobs")
    else
      error 'claim failed'
    fi
  fi
  # The wanted state is applied whether or not a build was claimed (a registry login or the disk
  # floor holds builds, never activations).
  activation
  ((mig_early)) || migration
  distribution
  summary
}

main "$@"
