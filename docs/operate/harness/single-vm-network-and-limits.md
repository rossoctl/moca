---
sidebar_position: 4
title: 'Single VM: sandbox network and limits'
description: How a single-VM install connects and confines its sandbox containers, and what it does not protect against.
---

# Single VM: sandbox network and limits

> **Preview.** The single-VM deployment is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](#limits).

This page explains how the sandbox containers of a [single-VM](single-vm.md) install reach the
relay, what the firewall lets them reach, and what this deployment does not protect against. Read
the limits before you let more than one person use the VM.

Tested on Amazon Linux 2023 with rootful podman 5.8.7, netavark 1.17.2 and nftables 1.0.4,
2026-10-14.

## How a sandbox reaches the relay

Each sandbox container runs the container worker (`remote-worker/cmd/worker`). It reads three
settings from its environment, and none of their defaults works in a podman container: `localhost`
inside the container is the container itself, every container would share one id, and the default
token never matches a real relay. So `setup-vm.sh` sets all three for each container:

- `SANDBOX_ID=sh-sandbox-<i>`, unique per container;
- `SANDBOX_TOKEN=<the value of SH_RELAY_TOKEN in the installed relay.env>`;
- `RELAY_ADDR=<SH_SANDBOX_RELAY_ADDR, or host.containers.internal:<SH_RELAY_PORT>>`.

**The relay token.** The relay rejects every attach while `SH_RELAY_TOKEN` is unset, including a
tokenless one. `relay.env.example` ships it commented out, because it is your secret, not a default.
So `setup-vm.sh` checks the installed `relay.env` for a non-empty `SH_RELAY_TOKEN` before it starts
any sandbox, and stops with a clear message if it is missing. The script creates `relay.env` on its
first run, so on a fresh VM there is nothing to edit until then (see
[Bring it up](single-vm.md#bring-it-up)). After that run:

```bash
sudoedit /etc/serverless-harness/relay.env   # set SH_RELAY_TOKEN=<a shared secret>
sudo ./deploy/vm/setup-vm.sh                 # re-run; the edited file is preserved
```

Appending also works once the file exists:
`echo 'SH_RELAY_TOKEN=…' | sudo tee -a /etc/serverless-harness/relay.env`. The script reads the
value back out of `relay.env` and passes exactly that to every container it starts, so this one
file is all you edit.

**The relay address.** `host.containers.internal` is podman's name for the host, like Docker's
`host.docker.internal`. Podman's own `host-gateway` value would resolve it to every port the host
binds on `0.0.0.0`. So `setup-vm.sh` runs the sandboxes on their own network, `moca-sandbox`
(subnet `MOCA_SANDBOX_SUBNET`, default `10.89.40.0/24`), and pins `host.containers.internal` to that
network's gateway (`MOCA_SANDBOX_GATEWAY`, default `10.89.40.1`) with `--add-host` on every
`podman run`. The port is `SH_RELAY_PORT` from the installed `relay.env`, or `8443` if that line is
missing. If this address does not resolve on your VM, set `SH_SANDBOX_RELAY_ADDR` to the whole
address.

**The exec port is not on the sandbox network.** The relay serves `SandboxExec`, the port the
supervisor sends commands through, on loopback only (`MOCA_RELAY_EXEC_ADDR=127.0.0.1:9444`). Only
the relay and the supervisor hold its token, `MOCA_RELAY_EXEC_TOKEN`.

If a sandbox cannot attach, try `SH_SANDBOX_RELAY_ADDR` first (or, if podman cannot resolve
`host.containers.internal`, the VM's real gateway or bridge address). `sudo nft list table inet
moca_sandbox` shows the loaded firewall rules.

## The sandbox firewall

A separate network changes only the address a sandbox dials. Podman still routes the whole subnet to
the host through the gateway. So `setup-vm.sh` also renders an nftables table
(`$SH_ENV_DIR/moca-sandbox.nft`, table `inet moca_sandbox`) and loads it with `nft -f`.

What the table allows from the `moca-sandbox` bridge (`MOCA_SANDBOX_BRIDGE`, default
`moca-sandbox0`, pinned when the network is created and checked on every run):

- replies on connections that are already established, on that bridge only;
- new IPv4 connections from the sandbox subnet to the relay's attach port (`SH_RELAY_PORT`);
- new IPv4 connections to DNS (port 53, answered by podman's resolver on the gateway).

Everything else arriving on the bridge for the host is dropped, IPv6 included. The rules match the
bridge, not only the source address, because netavark leaves IPv6 enabled on the bridge and in every
container, so link-local IPv6 would otherwise reach the host. Redis is on podman's default network,
which `isolate=strict` keeps unreachable from the sandboxes.

Forwarded traffic, meaning a sandbox's outbound connections to the internet, is not filtered,
except for link-local addresses (next section).

**It survives a reboot and fails closed.** `deploy/vm/systemd/moca-sandbox-firewall.service` is a
oneshot unit ordered `Before=` `sh-relay.service` and `podman-restart.service`, and `RequiredBy=`
both. It reloads the table on every boot, before the relay or any sandbox starts. If the table does
not load, the relay does not start and neither does `podman-restart.service`, which keeps Redis and
every sandbox container down until the firewall loads.

## Cloud instance metadata

On a cloud VM, the instance metadata service can hand out the instance role's credentials. They
belong to the host, not to any user. The table's forward chain drops link-local destinations
arriving from the sandbox bridge: `169.254.0.0/16`, which includes `169.254.169.254`, and the IPv6
metadata address `fd00:ec2::254`. That blocks the link-local metadata endpoints AWS, GCP, Azure and
OCI serve.

It does not cover clouds that serve instance data from routable addresses, such as Alibaba's
`100.100.100.200` or Azure's WireServer `168.63.129.16`. Harden the platform on every cloud: it adds
a second layer where the table covers the endpoint, and it is the only barrier where it does not. On
EC2, require IMDSv2 with a hop limit of 1, so a request forwarded from a container cannot get a
token even if the table is ever unloaded:

```bash
aws ec2 modify-instance-metadata-options --instance-id <id> \
  --http-tokens required --http-put-response-hop-limit 1
```

Other clouds have an equivalent setting.

## Limits

The single VM is a Preview deployment. It does not provide:

- **TLS.** The control plane and the supervisor speak plain HTTP. Reach them through an SSH tunnel
  or a firewall allowlist ([Reach it](single-vm.md#reach-it)).
- **Sandbox egress control.** A sandbox container reaches the whole internet, on any port, with no
  proxy and no allowlist. Only link-local metadata and the host itself are blocked (above). For
  sandboxes that reach only an allowlist, use the [microVM tier](microvm-tier.md).
- **Sandbox isolation between users.** Session ownership is enforced: each user lists only their own
  sessions, and another user's session answers 404. But on the container tier, every user's turns
  lease the same sandbox containers. Each session gets its own directory under `/workspace`, which
  keeps sessions from colliding, but it is not a security boundary: sessions share the container,
  the Unix user and the process list, and a command can `cd ..` into another session's directory.
- **Ownership against loopback access.** The session-ownership index is in Redis on
  `127.0.0.1:6379`, with no password. Anyone with a shell or an unrestricted SSH forward on the VM
  can rewrite it. Restrict non-operator SSH accounts ([Reach it](single-vm.md#reach-it)).
- **A uid boundary.** The control plane, the supervisor and its workers all run as `harness`.
  `LoadCredential=` keeps secrets out of env files and child processes' environments, not out of
  reach of a compromised `harness` process.
- **Credentials kept from the workers.** Under the default `MOCA_TENANCY=single`, the worker running
  a turn receives the user's real inference credential for the length of the turn. The sandbox
  never receives it (an exec carries only the command, its input, a timeout and the workspace key),
  but one harness process holds every active user's key. Every user who can log in is served.
- **Multi-host credentials.** The file credential store is for one host. `setup-vm.sh` does not
  wire Vault.
- **Parity with a Kubernetes pod.** The units carry systemd hardening (`ProtectSystem=strict`,
  `NoNewPrivileges=true`, `SystemCallFilter=` and others), which narrows each process's filesystem
  and system-call surface. That is not equivalent to a pod's `securityContext`, and systemd has no
  per-unit egress control like a Kubernetes `NetworkPolicy`.
- **A workspace that outlives a long pause.** A container sandbox deletes a session's directory
  after 30 minutes without a command (the worker's default; `setup-vm.sh` does not change it). The
  next turn starts in an empty directory and reports a workspace reset (`workspace reset: …`).
- **Session discovery.** `/v1/sessions/{id}/resources` answers `sandbox.phase: "unknown"` on a VM,
  because there is no Kubernetes API to ask. `mocactl` does not use this route.

**Keeping users' keys from the workers (`MOCA_TENANCY=multi`).** Under `multi`, a worker gets a
short-lived grant instead of the user's key, and the control plane swaps the grant for the key on
the model request. It does not isolate users' sandboxes. `setup-vm.sh` does not configure it. To
turn it on, edit `/etc/serverless-harness/control-plane.env`:

1. `MOCA_TENANCY=multi`.
2. `MOCA_GRANT_SIGNING_KEY`: an Ed25519 PKCS#8 key, and NOT the one in
   `SH_SESSION_TOKEN_PRIVATE_KEY` (a shared key refuses to boot).
3. `MOCA_INFERENCE_ADDR`: the inference listener's bind address, for example `127.0.0.1:3130`
   while the workers are on this VM.
4. `MOCA_INFERENCE_URL`: only when the bind is a wildcard, since `0.0.0.0` is not dialable.

Set `MOCA_TENANCY=multi` in `supervisor.env` too (both processes must agree; the workers then
require `SH_REQUIRE_AUTH=true`), and restart `sh-control-plane.service` and `sh-supervisor.service`.

**Not tested:** hosts that enforce SELinux or AppArmor, rootless podman, a distribution-packaged
podman, and a real reboot. The fail-closed firewall ordering was exercised with `systemctl`, not a
boot.
