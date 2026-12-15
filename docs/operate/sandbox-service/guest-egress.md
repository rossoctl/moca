---
sidebar_position: 7
title: Guest egress and credentials
description: What a Moca Sandbox guest may reach, how its egress is recorded, how stored credentials are injected, and how to keep them in Vault.
---

# Guest egress and credentials

> **Preview.** Guest egress and egress credentials are implemented but not yet declared Stable;
> interfaces and limits may change. Known limits:
> [Limits operators must know](runbook.md#9-limits-operators-must-know).

This page is for operators who decide what a sandbox may reach on the network. It covers the
egress proxy on each KVM host, the egress records users and graders read, credential injection,
and keeping stored credentials in Vault. To rotate the key that seals stored credentials, see
[Rotating the credential KEK](runbook.md#rotating-the-credential-kek).

## Guest egress

`install-host.sh` installs and starts one `moca-egress` per host (`moca-egress.service`) before the
first worker. It wires every template worker to the proxy's control socket
(`MOCA_EGRESS_CONTROL_SOCK=/run/moca-egress/control.sock` in the worker env), with a drop-in,
`sbx-worker@<id>.service.d/egress.conf`, that orders the worker after `moca-egress`. A
`--no-egress` worker gets neither, so it never starts a `moca-egress.service` the host has.

A sandbox can then reach only the hosts on the allowlist. Everything else is refused with a named
error (`destination_denied`), never a timeout. No credential is involved. For a plain-HTTP request,
the refusal's body tells the user or agent that the host is not on the allowlist and to ask you.
An HTTPS request is refused at its `CONNECT`: most clients (curl, git, pip) show only `403` or
`CONNECT tunnel failed`, with the `X-Moca-Egress-Error` header under `curl -v`. The agent's sandbox
instructions carry the rule.

- **The allowlist** is `MOCA_EGRESS_ALLOW` in `/etc/sbx/moca-egress.env`, a comma-separated list of
  hosts. The first install seeds it from `deploy/sbx/egress-allow.env` beside the installer (or
  from `MOCA_EGRESS_ALLOW` in the installer's environment, on the first write only). A re-run never
  overwrites it.
  - To change it on one host, edit `/etc/sbx/moca-egress.env` and run
    `sudo systemctl restart moca-egress`. Open tunnels end on the restart; new ones work at once.
    Restart it after rebuilding the binary too.
  - To change the default for new hosts, edit `deploy/sbx/egress-allow.env` in the repository (its
    header gives the format and the entry groups).
- **Allow everything: `MOCA_EGRESS_ALLOW=*`** (nothing else on the line). Every destination is
  permitted, private and local addresses included. Only the always-refused tier stays (cloud
  metadata endpoints, link-local, multicast), so a sandbox still cannot fetch the host's instance
  credentials. It does include the host's own loopback (`127.0.0.0/8`, `::1`) and interface
  addresses: a sandbox can reach every service listening on the KVM host. Do not use it on a host
  that runs anything else, or where loopback services trust the local network. Use it for trusted
  research rigs only. The startup log says `allow-all mode`.
- **Allow the public internet: `MOCA_EGRESS_ALLOW=public`** (nothing else on the line). The
  allowlist is off, so every public destination is reachable, but private addresses stay refused:
  loopback, private, CGNAT and reserved space, and the host's own interface addresses, exactly as
  with a list. `MOCA_EGRESS_PERMIT_CIDRS` still lets a chosen internal prefix through. Use it for a
  research rig that wants open internet egress without exposing the rig itself (sshd, postfix, any
  loopback service) to its sandboxes. The startup log says `allow-public mode`.
- **Another install's `moca-egress.service`.** A host that also runs a Moca Harness microVM worker
  (`deploy/microvm`) already has one. If `/etc/systemd/system/moca-egress.service` exists and
  `/etc/sbx/manifest` has no `egress unit` line for it, `install-host.sh` logs
  `reusing the existing moca-egress.service (not installed by this script)`, wires the workers to
  its socket, and touches nothing else. Its allowlist is then that install's
  `/etc/serverless-harness/moca-egress.env`.
- **Ownership is by content.** The manifest records a digest of the unit it installed. If another
  install (`setup-microvm.sh`) later replaces `moca-egress.service`, a re-run logs
  `changed by another install; reusing it` and leaves it alone, and the last uninstall keeps it.
- **`--no-egress`** installs a worker without `MOCA_EGRESS_CONTROL_SOCK` and installs no egress
  unit. The guest has no network.
- **Snapshots.** A golden snapshot from an older `build-snapshot.sh` has no guest egress listener.
  Rebuild it with the current one ([microVM tier](../harness/microvm-tier.md)).
- **If it fails to start,** the install names `journalctl -u moca-egress` (often a bad
  `/etc/sbx/moca-egress.env`). Fix it and re-run `install-host.sh`.
- **Uninstalling** the last worker also stops and removes the `moca-egress.service` this script
  installed. An allowlist you edited stays (`kept ... (edited)`).

## Egress records

The [template host agent](template-hosts.md)'s wanted-state run (`sbx-host-agent-wanted`, every
15 s) also ships the proxy's audit events to the control plane. Each lands in its sandbox's egress
log: `mocactl sbx egress [ID]`, or `GET /v1/sandboxes/{id}/egress`. There is nothing to install: no
new unit, timer or setting.

Paths are logged without query, fragment or userinfo, and an injected credential appears by name
only. A secret a guest puts in a URL path segment is logged as sent.

- **On or off.** It is on while `systemctl is-active moca-egress.service` says active, and off
  otherwise (a `--no-egress` host, or a `moca-egress` not started). Active, not enabled:
  `install-host.sh` reuses a `moca-egress.service` another install owns without enabling it, and
  that install may start it only for a while. On such a host, whether the agent reads the proxy's
  journal follows that unit's state. While it runs, the agent reads its events every 15 s, ships
  only this host's own sandboxes' events (`egressSids`), and counts the rest `egressNotOurs`.
  Nothing of the other install's leaves the host, but check the unit's state before you rely on it.
  Off, the agent reads no journal, posts nothing and writes no cursor; its summary says
  `"egress":"off"`.
- **Only this host's sandboxes' events leave it.** The wanted state names them (`egressSids`: the
  workspace keys of the sandboxes on this host's workers, live or ended within 600 s). An event
  with any other `sid`, such as a Moca Harness session's on the same proxy, stays in the journal and
  is only counted (`egressNotOurs`). The list is read before the journal, so for a batch with a
  `sid` not in it (a sandbox created in between, at its first egress) the agent reads the wanted
  state again before it leaves anything out. If that read fails, nothing is sent and the cursor
  stays. The proxy's `audit_dropped` reports are sent. Against a control plane whose wanted state
  has no `egressSids`, the agent sends nothing, keeps its cursor, and says so in an error line.
- **A time budget.** A run starts no new batch 120 s after its egress step began, so slow posts
  never hold the wanted unit (`TimeoutStartSec` 5 min) and its activations. The cursor stays at the
  last batch taken, and the next run goes on.
- **It only reads.** The agent reads `journalctl -u moca-egress.service` and never starts, stops or
  configures `moca-egress`, so a failed post never blocks or changes a guest's egress.
- **Where it is.** The journal cursor after the last event the control plane took is
  `/srv/sbx/egress.cursor`; a batch being sent is `/srv/sbx/egress.pending.json` (both 0600).
  Without a cursor, the first run starts at this boot.
- **If a post fails** (the control plane down, a 5xx, or a 404 from an older one), the summary
  counts an error (`egress post failed: the cursor stays, the next run retries (HTTP <code>)`), the
  cursor stays, and the next run sends the same batch first. The control plane takes a repeated
  batch once (idempotent by host and cursor). A run sends up to 10 batches of 1000 entries.
- **A batch refused as malformed** (400 `invalid_request` or `invalid_json`) would fail every
  retry. So it is moved to `/srv/sbx/egress.rejected/<UTC time>-<pid>.json` (0600), the cursor moves
  past it, and the error names the file (`egressRejected` in the summary). Its events are in no
  sandbox's log: look at the file, and fix the agent or the control plane.
- **A cursor the journal no longer has** (rotated away, or from another machine) is an error:
  `the journal cursor is no longer valid; restarting from this boot`. journalctl itself does not
  fail on such a cursor, so before its first read the agent checks that the cursor still names an
  entry. Entries rotated away before they were sent are lost with the journal. The old cursor is
  kept as `/srv/sbx/egress.cursor.stale`, and shipping restarts from this boot's first entry.
  Entries already sent are skipped (`egressSkipped`), using `/srv/sbx/egress.mark` (the last sent
  entry's boot id and monotonic time). Without a mark, the restart sends this boot's entries again,
  and the control plane stores them twice; the agent says so in an error line (`no position mark`).
  Entries of an earlier boot that the old cursor had not reached are not read.
- **A journal read never stalls the run.** Each read (the cursor check and the batches) runs with
  SIGPIPE at its default, so journalctl ends when the agent has its batch: the units set
  `IgnoreSIGPIPE=no`, and the agent resets it for journalctl with `env --default-signal=PIPE`
  (GNU coreutils 8.31+, where `env` has it). Each read is also bounded by
  `SBX_AGENT_JOURNAL_TIMEOUT_S` (1-3600 s, default 60). A read stopped at the bound is an error line
  (`the journal read was stopped …`), never the run's end, and never makes the cursor stale: a full
  batch is used, and a short one is read again next run. A cursor check stopped before it named the
  entry keeps the cursor and skips the step this run. `--check` says which of the two safeguards
  this host has.
- **What is kept.** Each event with its fields and values as the proxy wrote them (the agent
  decodes and re-encodes each one, so the bytes may differ; the control plane stores its own
  canonical line), for as long as the sandbox record (`SBX_RETENTION_DAYS`). A log holds at most
  10,000 events (`EGRESS_LOG_CAP`) and 4 MiB of stored lines (`EGRESS_LOG_BYTES`), and all logs
  together at most 64 MiB (`EGRESS_TOTAL_BYTES`), inside the 256 MiB Redis has in all. Redis's own
  per-entry overhead comes on top. An expired log gives its bytes back at a later append.
- **Completeness.** An event over 8 KiB is not sent (only its sandbox id is). The agent reads the
  journal with `--all`, so an event up to 8 KiB is sent whole. A journal entry whose message is not
  UTF-8 text cannot be read for its sandbox: the agent says so in an error line. A log's `dropped`
  counts those (`invalid`), events past its cap (`cap`) or past the total budget (`budget`), and the
  proxy's own `audit_dropped` reports, charged to every sandbox on the host's workers live within
  60 s before each. `complete` is `dropped == 0`. The sandbox's end record (`sandbox`,
  `state: terminated`) names `egress: {events, sha256, dropped, droppedBy, complete}`. If events
  arrive in the 600 s after the end, a later `sandbox` record with `state: egress` names the final
  log. Whoever grades the run decides whether an incomplete log still counts.
- **Check a saved copy offline.** Wait until the log is sealed: `sealed` in
  `mocactl sbx egress ID` (`summary.sealed: true` with `--json`). It is sealed at the host janitor's
  first sweep at least 600 s after the sandbox ends. Until then the control plane still takes the
  sandbox's last events, and a changed log gets a later `state: egress` record that an earlier copy
  no longer matches. Then save it with `mocactl sbx egress ID --ndjson > log.ndjson`, take the
  [provenance export](template-policy.md#provenance-records-export-verify-and-redact), and run
  `verify-provenance.py EXPORT.json --egress ID=log.ndjson`. (`mocactl sbx egress ID --verify`
  checks the log served against the control plane's summary of it, not against the end record; on
  an open log it says when events arrived while it read.)
- **Deploy the control plane first.** An older one answers 404 on the egress route, and the agent
  keeps its batch and retries.
- **To turn it off** on a host without disabling egress: there is no switch but the unit's state.
  Roll back the host agent instead (`install-host.sh` with the previous tree).

## Credential injection (`--egress`)

With credential injection, users store credentials (`mocactl sbx credentials`) and the host's
egress proxy adds them to a guest's requests, so the secret never enters the sandbox.

**Before either procedure,** set `SBX_EGRESS_CREDENTIALS=1` (and optionally `SBX_EGRESS_HOSTS`) in
`setup.sh`'s env file ([settings](settings.md#optional-inputs)) and run `setup.sh`. It writes
`deploy/sbx/.generated/egress/<host id>/` (`egress.env`, `egress.token`, optional `api-ca.crt`).
Pass that `<host id>` directory to `--egress`, not its `egress/` parent.

What `install-host.sh --egress` does:

- It generates the host's interception CA once (`/etc/sbx/egress/ca.crt`, `ca.key`), writes the
  token (0600) and the drop-in `moca-egress.service.d/sbx-credentials.conf`, then restarts
  `moca-egress`.
- On a host with no worker yet, it first installs `moca-egress` itself, as a worker install does,
  so the CA exists before the first build that needs it.
- It refuses a host whose `moca-egress.service` it did not install (the Moca Harness unit is
  configured by its own installer).
- `--egress-ca-out` prints the CA path (generating the CA if absent) and does nothing else.
- Once the drop-in exists, a worker install refuses a snapshot whose `manifest.json`
  `egress_ca_sha256` is missing or differs, before systemd is touched. The exception is a worker
  installed with `--no-egress`: its guest has no network, so it never meets the CA (a template with
  `egress: false` is built without it).

**Fresh host** (no worker installed):

1. `sudo deploy/sbx/install-host.sh --egress .generated/egress/<host id>`. It installs
   `moca-egress` with no worker, generates the CA and writes the drop-in, in one run.
2. Build the snapshot with the CA:
   `deploy/microvm/build-snapshot.sh --egress-ca /etc/sbx/egress/ca.crt --out /srv/sbx/snapshots/<image>`,
   or for a template, `template-build.sh SPEC --egress-ca /etc/sbx/egress/ca.crt ...`
   (`deploy/sbx/template-onboarding/ONBOARDING.md`). The host agent passes `--egress-ca` itself for
   self-serve templates, since the drop-in already exists ([template hosts](template-hosts.md)).
3. `sudo deploy/sbx/install-host.sh WORKER_BUNDLE --snapshot <image>`.

**Existing host** (worker already installed):

1. `sudo deploy/sbx/install-host.sh --egress .generated/egress/<host id>`.
2. `deploy/microvm/build-snapshot.sh --egress-ca /etc/sbx/egress/ca.crt --out /srv/sbx/snapshots/<new image>`.
3. Reinstall each worker with `--snapshot <new image>`.

Between `--egress` and the reinstall, users with a stored credential see guest TLS failures on
intercepted hosts, because the old snapshot does not trust the new CA. Reinstall promptly. The same
applies to a CA rotation.

The default allowlist (`MOCA_EGRESS_ALLOW`) does not include `api.githubcopilot.com`. Add it to
`/etc/sbx/moca-egress.env` for the `github-mcp` preset, which otherwise gets
`403 destination_denied`.

**Sandboxes that drive a Kubernetes or OpenShift API.** Two operator-side facts matter: the
destination must be on the allowlist, and the cluster API's CA must be trusted upstream
(`MOCA_EGRESS_UPSTREAM_CA`). Otherwise every request fails as `502 upstream_unverified` before
credentials are considered. The user side (a service-account token as a stored credential, plus
the placeholder kubeconfig that carries it) is in
[Use credentials](../../sandbox/how-to/egress-credentials.md#kubernetes-and-openshift-clusters),
with a runnable example at `deploy/sbx/examples/ocp-cred-prepare.sh`.

**Rotating the CA.** A re-run keeps the CA. To rotate it, delete `/etc/sbx/egress/ca.crt` and
`ca.key`, re-run `--egress`, then rebuild every snapshot (step 2). `--uninstall-egress` removes the
drop-in, token and API CA, and keeps the CA, because existing snapshots were built with it.

**Turning credential injection off.** First run `install-host.sh --uninstall-egress` on every KVM
host, then run `setup.sh` with `SBX_EGRESS_CREDENTIALS=0`. With the cluster side off, the lookup
route is unmounted (404). A host that still has the drop-in treats the 404 as an error and answers
`503 credential_unavailable` on every allowlisted request, a plain `git clone` by a user with no
credential included. The PVC and the `sbx-egress` Secret stay, so turning it on again finds the
stored credentials. The reverse rule: never run `--egress` against a cluster that is still off.

## Vault instead of the PVC

`SBX_CREDENTIAL_STORE=vault` with `SBX_VAULT_ADDR` points the control plane at a Vault KV v2 mount
instead of the PVC (the `deploy/k8s/overlays/ocp-sbx/egress-credentials-vault` component). The KEK
is unchanged and still lives in `sbx-egress`: Vault holds ciphertext, so the key that opens it must
not be in Vault.

The minimum policy needs no `list` (one object per subject, by hash, read by exact name) and no
`delete` (deleting a credential rewrites the subject's document, a check-and-set `update`):

```hcl
path "secret/data/moca/credentials/*" {
  capabilities = ["create", "read", "update"]
}
```

- **Match the path to your settings.** `secret/` and `moca/credentials` are the defaults of
  `SBX_VAULT_KV_MOUNT` and `SBX_VAULT_PATH`; if you set either, change the policy to match. The
  `data/` segment is KV v2's own (KV v1 does not work).
- **`read` is needed even for writes.** A write is read-modify-write under check-and-set, and the
  version it names comes from reading the entry's `metadata.version`. With only `create` and
  `update`, writes fail in a way that looks like a concurrency problem, not a permissions one.

Two things the deployment does not do for you. **Both must be in place before the switch works**:

- **The token.** `VAULT_TOKEN_FILE=/run/vault/token` is read again on every request, so a Vault
  Agent sidecar can log in (AppRole, say) and renew it, and the control plane never holds a
  long-lived token. The sidecar is not part of the component, because its auth method is yours to
  choose. **Until something writes that file, the pod does not start.** The store checks the file
  at boot with one read, so a missing or empty file fails startup, with the path in the log.
  `/run/vault` is an empty in-memory volume until an Agent fills it. A 503 comes later, if a file
  that was readable at boot stops being readable. Expect `CrashLoopBackOff` on the first roll after
  the switch if the sidecar is not in place; check the control plane's log for the token path
  before you suspect Vault.
- **Reaching Vault.** The control plane's NetworkPolicy allows egress to Redis and to port 443 on
  **public** addresses only. It excepts `10/8`, `172.16/12`, `192.168/16`, `100.64/10` and
  `169.254/16`. An internal Vault is usually in one of those ranges and on 8200, so it is
  unreachable until you add a narrow egress rule for that address and port in your own overlay. Do
  not widen the policy to all private addresses. A private CA on that Vault also needs
  `NODE_EXTRA_CA_CERTS`.

Switching an existing deployment does **not** migrate what the PVC store already holds. The file
and Vault stores share the document format and the envelope, so a migration would copy the
ciphertext as it is, without decrypting it, but no tool in the repository does it yet. Known issue:
[#823](https://github.com/rossoctl/moca/issues/823).
