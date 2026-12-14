---
title: Add microVM hosts
description: Attach KVM hosts outside an OpenShift cluster to Moca Harness, so each command runs in a fresh Firecracker microVM; add, revoke and troubleshoot hosts.
sidebar_position: 8
---

# Add microVM hosts

> **Preview.** The microVM tier is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [Limits](microvm-tier.md#limits).

Use this page to run agent commands in Firecracker microVMs when Moca Harness runs on OpenShift.
Moca Harness stays in the cluster. Only the microVMs need a KVM host, bare metal or a VM with nested
virtualization. Each host runs `microvm-worker` and attaches to the in-cluster relay over TLS,
through a ghostunnel sidecar behind the passthrough Route `moca-relay`. The cluster issues each
host's token. The relay reads the tokens from a mounted Secret on every attach, so adding a host
restarts nothing.

**OpenShift with `--target ocp` only.** `setup.sh` refuses `SH_P4_SANDBOX_IDS` on Kind and on
`ocp-single`. (`P4` in setting names is the microVM tier's former name.)

## Choose the sandbox mix

A stack can run microVM hosts beside its container sandboxes, or instead of them, and can run
several microVM hosts:

```bash
# Two container sandboxes and one microVM host.
SH_SANDBOX_COUNT=2 SH_P4_SANDBOX_IDS=moca_microvm_0 deploy/k8s/setup.sh --target ocp
# MicroVM hosts only.
SH_SANDBOX_COUNT=0 SH_P4_SANDBOX_IDS=moca_microvm_0 deploy/k8s/setup.sh --target ocp
```

**A mixed stack has two tiers** (`SH_SANDBOX_COUNT` above 0 and `SH_P4_SANDBOX_IDS` not empty).
`setup.sh` writes `SH_SANDBOX_TIERS=container,microvm` to `moca-settings` and logs
`two sandbox tiers`. A session is created in a tier, and every turn of it runs there. A user picks
the tier when creating the session, in `mocactl`'s New Session overlay or with
`mocactl run --new --option sandboxTier=microvm`. A session that names none gets the default tier.
Each session returns to the sandbox that holds its workspace.

- **`SH_SANDBOX_DEFAULT_TIER`** (`container` or `microvm`, default `container`) sets that default. It
  is sticky; `SH_SANDBOX_DEFAULT_TIER=` returns it to `container`. Any other value is refused.
- **A single-tier stack** (containers only, or microVMs only) is untiered: both tier settings are
  empty, and a stored `SH_SANDBOX_DEFAULT_TIER` is kept but unused.
- **On a mixed stack, every worker must advertise its tier.** An older container sandbox image or
  `microvm-worker` advertises none and receives no sessions. Upgrade the sandbox image and every
  host's `microvm-worker` together.

Rules for the host IDs:

- IDs match `^[A-Za-z_][A-Za-z0-9_]*$` (no dashes: the relay looks each one up by name), are
  comma-separated, and are each listed once.
- `DIR` is reserved and refused.
- The list is sticky; `SH_P4_SANDBOX_IDS=` clears it ([Remove every host](#remove-every-host)).

The relay's certificate:

- `--relay-tls-cert FILE --relay-tls-key FILE` installs your certificate for
  `moca-relay-moca.<apps domain>`. Without them, a self-signed one is generated once and kept.
- When the certificate is self-issued, every host bundle carries it as `relay-ca.crt`. A certificate
  issued by another CA is not shipped: that CA must already be trusted system-wide on the hosts.

`setup.sh` ends by printing, for each ID, the bundle path and the commands to install it:

```
P4 hosts attach to https://moca-relay-moca.<apps domain> (the relay, TLS passthrough). One bundle each -- it holds
that host's relay token, so copy it straight to the host, install it, then delete the copy:
  moca_microvm_0:  <checkout>/deploy/k8s/.generated/ocp/p4/moca_microvm_0
    ssh <kvm-host> rm -r moca-p4-moca_microvm_0   (an earlier copy, if any: scp -r would nest into it)
    scp -r <checkout>/deploy/k8s/.generated/ocp/p4/moca_microvm_0 <kvm-host>:moca-p4-moca_microvm_0
    on <kvm-host>, from a moca checkout:  sudo deploy/microvm/setup-microvm.sh --remote ~/moca-p4-moca_microvm_0
```

The bundle (`worker.env` and `relay-ca.crt`, mode 0600, in a 0700 directory) holds that host's relay
token. Copy it straight to its host and delete your copy once it is installed.

**Always remove the old copy before you copy a bundle again** (after a new certificate, or an ID
removed and added back), as the printed `ssh <kvm-host> rm -r moca-p4-<id>` does. `scp -r` into an
existing directory nests the copy as `moca-p4-<id>/<id>`, and `--remote` would then install the stale
bundle at the top.

## Install a host

The host needs what the [microVM tier](microvm-tier.md#prerequisites) lists: `/dev/kvm`, Firecracker
and jailer, a [golden snapshot](microvm-tier.md#build-the-golden-snapshot), and Go or `MICROVM_BIN`.
It does **not** need Moca Harness installed. It also needs outbound TCP 443 to the relay Route's
host. Check that first:

```bash
curl -v https://moca-relay-moca.<apps domain>
```

A completed TLS handshake proves the relay is reachable, even if curl then stops at a certificate
error (as it does with the default self-signed certificate). A timeout or `Connection refused` means
it is not.

Then run the printed commands. `setup-microvm.sh --remote <bundle>`:

- installs the worker with the bundle's address, TLS settings, ID and token (the cluster's token
  replaces any local one);
- installs `relay-ca.crt` as `/etc/serverless-harness/microvm-relay-ca.crt` (the directory name is
  Moca's former name);
- swaps the worker's drop-in to `50-moca-remote.conf`;
- on a host that also runs a local Moca Harness with both tiers, removes `microvm-tiers.env` and the
  two `50-microvm-tiers.conf` drop-ins and try-restarts `sh-supervisor` and `sh-control-plane`,
  because the local install is container-only from then on.

It finishes only once the worker's current process has logged `attached, serving execs` and the
attach has then held for `MICROVM_ATTACH_SETTLE` seconds (default 5, at least 1) with no reconnect,
all within `MICROVM_ATTACH_TIMEOUT` (default 60). The hold matters because the worker logs
`attached` before the relay checks the token. If the attach does not hold, the script exits and
names that process's journal (`journalctl -u microvm-worker _SYSTEMD_INVOCATION_ID=…`), which
carries the TLS or token error.

Running `setup-microvm.sh` again **without** `--remote` switches the host back to its local relay
and its local token.

## Verify

```bash
K8S_LIVE_SMOKE=1 SMOKE_MODEL_URL=… SMOKE_MODEL_TOKEN=… deploy/k8s/smoke.sh --target ocp --tier p4
```

**Look for:** `FAIL=0`. With `--tier p4`, the smoke checks that:

- every microVM host ID is attached, and on a mixed stack each one advertises the `microvm` tier
  (`moca.dev/tier`);
- a turn runs on a kernel that is no node's and writes a file, and a second turn reads it back;
- through the relay Route, a wrong attach token is refused, and SandboxExec is not served even with
  the exec token;
- with `SMOKE_P4_ADD_ID=<scratch id>`, `setup.sh` can add that ID and remove it again with the relay
  pod still the same one, with no restart.

On a mixed stack every smoke session asks for its tier (`microvm` with `--tier p4`, `container`
without), so run the smoke both ways to test both tiers.

## Add and revoke hosts

- **Add** an ID to the list and re-run `setup.sh`. The new token reaches the relay within the
  kubelet's Secret sync, about a minute, and the host's next attach succeeds. Attached hosts stay
  attached.
- **Revoke** by removing the ID and re-running. Its token and bundle are deleted. After the same
  sync, its **next** attach is refused. A host already attached stays attached until its stream
  drops. To cut it off at once, restart the relay
  (`kubectl -n moca rollout restart deployment/sandbox-relay`), which detaches every sandbox for a
  moment.

### Remove every host

Clear the list with `SH_P4_SANDBOX_IDS=`. On a microVM-only stack, also set `SH_SANDBOX_COUNT` above
0, to return to container sandboxes. A mixed stack becomes untiered. The relay pod loses its TLS
sidecar. `setup.sh` applies without pruning, so delete the four objects it leaves behind:

```bash
kubectl -n moca delete route/moca-relay service/sandbox-relay-tls \
  networkpolicy/sandbox-relay-from-router secret/moca-relay-tls
```

The Secret `moca-relay-sandbox-tokens` stays, emptied, on purpose: an empty Secret revokes every
host. Once `moca-relay-tls` is deleted, adding hosts again generates a new self-signed certificate
(unless you pass `--relay-tls-cert`), so copy every bundle again.

On each host, uninstall the worker as the [microVM tier](microvm-tier.md#uninstall) describes.

## Troubleshooting

The relay pod has two containers here, and the `tls` sidecar is listed first. Plain `kubectl logs`
and `kubectl exec` go to the relay (the pod's default container). To read the sidecar:
`kubectl -n moca logs deployment/sandbox-relay -c tls`.

**`setup-microvm.sh --remote` dies with `did not stay attached`.** Read the journal it names. A wrong
or revoked token shows as `attached, serving execs` followed at once by
`stream ended (…); reconnecting`: the bundle is stale, or its ID is no longer listed. Re-run
`setup.sh`, copy the fresh bundle and install it again.

**The worker journal says `missing selected ALPN property`.** The relay sidecar is not negotiating
`h2` (`--alpn h2` in `overlays/ocp/p4-relay`), which the worker's gRPC client requires.

**`x509: certificate signed by unknown authority`.** The bundle's `relay-ca.crt` was not installed
(re-run `--remote` with the full bundle), or your own certificate does not chain to a CA the host
trusts.

**The worker attaches, then drops every few minutes.** The router's idle timeout is shorter than the
stream's quiet periods. The Route carries `haproxy.router.openshift.io/timeout: 5m`, above the
worker's 30-second keepalive; check that the annotation survived.

**The smoke reports a microVM host ID missing.** That host's worker is not attached. Read its journal
on the host (`journalctl -u microvm-worker`).
