---
sidebar_position: 2
---

# Single VM

> **Preview.** The single-VM deployment is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](single-vm-network-and-limits.md#limits).

Use this page to install Moca Harness on one Linux VM. The supervisor, the sandbox relay and the
control plane run as systemd units. Redis and the sandbox containers run in podman beside them.

When it is running, see [Operate a single VM](single-vm-operations.md) for upgrades, reboots and
Redis, and [Sandbox network and limits](single-vm-network-and-limits.md) for what a sandbox can
reach. To add microVM sandboxes on the same host, see [MicroVM tier](microvm-tier.md).

> **Legacy names.** Paths and names such as `/etc/serverless-harness`, `/opt/serverless-harness`,
> `sh-supervisor.service` and the `SH_*` settings come from Moca's earlier name, "serverless
> harness". They are the real names: type them as written.

## Prerequisites

- **A Linux VM with systemd and [podman](https://podman.io/)**, with a netavark network backend that
  enforces `isolate=strict`. Use netavark 1.17.2 or later. `setup-vm.sh` refuses a podman that
  rejects the option, but it cannot detect one that stores the option without enforcing it.
  - Ubuntu 24.04 packages netavark 1.4.0. Podman stores `isolate=strict`, then the first sandbox
    fails to start with `netavark: unable to parse "isolate": provided string was not true or
false`, after the env files, units, Redis and the network are already in place. Install a newer
    netavark first. The static release binaries (`netavark.gz` and `aardvark-dns.gz` from the
    netavark and aardvark-dns releases) work when installed as
    `/usr/local/libexec/podman/netavark` and `/usr/local/libexec/podman/aardvark-dns`, which
    podman searches before `/usr/lib/podman`. `podman info` then reports the new version.
  - Some distributions package no podman; Amazon Linux 2023 is one. A static build such as
    [podman-static](https://github.com/mgoltzsche/podman-static) installs under `/usr/local`, and
    `sudo`'s `secure_path` there drops `/usr/local/bin`. `setup-vm.sh` then stops with
    "missing required commands: podman". Run it as
    `sudo env PATH="/usr/local/bin:$PATH" ./deploy/vm/setup-vm.sh`.
- **systemd 247 or newer** (for `LoadCredential=`). `setup-vm.sh` refuses an older one (RHEL 8
  ships 239), which would ignore the key and leave the control plane without its secrets.
- **`nft` (nftables)**, which loads the sandbox network's firewall.
- **Node.js 22+ and pnpm 9+** on the VM. The supervisor and the relay run directly with
  `node --import tsx`, not in containers.
- **Root access**, to install systemd units under `/etc/systemd/system`.
- **A system user and group named `harness`.** All three units run as `User=harness` and
  `Group=harness`:
  `sudo useradd --system --no-create-home --shell /usr/sbin/nologin harness`
- **For logins: a GitHub OAuth app with device flow enabled** (it is off by default), and outbound
  HTTPS from the VM to `github.com` and `api.github.com`. See
  [The GitHub OAuth app](#the-github-oauth-app). Without one, the control plane is installed but
  not started.
- **The checkout built.** `ExecStart=node --import tsx src/main.ts` needs `tsx` and the workspace's
  `link:` targets, which exist only after a build. Run once per checkout:

  ```bash
  git submodule update --init --recursive
  cd pi-fork && npm ci && npm run build && cd ..
  pnpm install
  ```

  `setup-vm.sh` refuses to continue if the build is missing. It does not run the build itself.

## Bring it up

A first run takes two invocations, by design. The first writes the env files and stops at a check
for `SH_RELAY_TOKEN` in `relay.env`. The relay rejects every sandbox without that token, so starting
containers before it is set would give sandboxes that can never attach. On a fresh VM:

```bash
cd /opt/serverless-harness          # this checkout, on the VM, already built
sudo ./deploy/vm/setup-vm.sh        # writes the env files, then stops at the token check
sudoedit /etc/serverless-harness/relay.env           # SH_RELAY_TOKEN=<a shared secret>
sudoedit /etc/serverless-harness/control-plane.env   # SH_GITHUB_CLIENT_ID, SH_PUBLIC_HARNESS_URL
sudoedit /etc/serverless-harness/supervisor.env      # SH_TURNS_PER_WORKER
sudo ./deploy/vm/setup-vm.sh        # installs units, starts containers, enables the services
```

The first invocation exits non-zero with a message naming `SH_RELAY_TOKEN` and the file. That is
the expected path, not a failure. The second invocation keeps the env files you edited and
continues. You can also pass the two control-plane settings to either run, as
`sudo env SH_GITHUB_CLIENT_ID=… SH_PUBLIC_HARNESS_URL=… ./deploy/vm/setup-vm.sh`. The script writes
each one only where `control-plane.env` has none.

Only the relay token blocks the second run. Without the control-plane settings, the control plane
is installed but not started. The script never starts the supervisor: you start it yourself once
`SH_TURNS_PER_WORKER` is set (below).

### What setup-vm.sh does

Across the two runs, in this order:

1. **Writes the env files.** `/etc/serverless-harness/supervisor.env`, `relay.env` and
   `control-plane.env` come from the `deploy/vm/env/*.example` templates, the first time only. A
   re-run never overwrites a file you edited. If `SH_GITHUB_CLIENT_ID` or `SH_PUBLIC_HARNESS_URL`
   is in the script's environment, it writes the value where the file has none, and warns if the
   two disagree.
2. **Checks `relay.env` for a non-empty `SH_RELAY_TOKEN`**, and stops if there is none.
3. **Generates `MOCA_RELAY_EXEC_TOKEN`**, the supervisor's credential for the relay's exec port,
   into both `relay.env` and `supervisor.env`, once. It checks that the relay's exec listener
   (`MOCA_RELAY_EXEC_ADDR`) and the supervisor's dial address (`SH_RELAY_ADDR`) agree, and stops
   naming both values if they do not.
4. **Generates the control plane's secrets**, once and only those missing (see
   [Secrets](#secrets)). On the run that generates the signing keypair, it points `supervisor.env`
   at this VM's control plane (`SH_CONTROL_PLANE_URL`) and sets `SH_REQUIRE_AUTH=true`.
5. **Installs the units** `sh-supervisor.service`, `sh-relay.service` and
   `sh-control-plane.service` into `/etc/systemd/system`, reloads systemd, and enables
   `podman-restart.service`, so the containers come back after a reboot.
6. **Starts Redis** (`sh-redis`) on podman's default network, published on `127.0.0.1:6379`. Its
   data is on the named volume `moca-redis` with AOF on (`redis-server --appendonly yes`), so
   sessions survive a re-run and a reboot. See
   [Redis persistence](single-vm-operations.md#redis-persistence).
7. **Creates the sandbox network and starts the sandboxes.** The `moca-sandbox` podman network
   (subnet `10.89.40.0/24`, gateway `10.89.40.1`, `isolate=strict`) gets an nftables firewall
   before the first sandbox starts. The script then pulls `SANDBOX_IMAGE` and starts
   `SH_SANDBOX_COUNT` (default 2) sandbox containers, `sh-sandbox-0` and up, wired to the relay.
   See [Sandbox network and limits](single-vm-network-and-limits.md).
8. **Starts the services.** It enables and restarts `sh-relay.service`. It enables
   `sh-control-plane.service` and restarts it once `SH_GITHUB_CLIENT_ID` and
   `SH_PUBLIC_HARNESS_URL` are both set. It only enables `sh-supervisor.service`.

### Start the supervisor

`SH_TURNS_PER_WORKER`, the per-worker cap on in-flight turns, ships empty on purpose: the right value
depends on your model, your workload and your VM, so measure it rather than guess. The supervisor
refuses to start while it is empty. Set it in `/etc/serverless-harness/supervisor.env`, then:

```bash
sudo systemctl start sh-supervisor.service
```

### Troubleshooting: "start request repeated too quickly"

If `sh-supervisor.service` crash-loops (for example, it was started before `SH_TURNS_PER_WORKER` was
set), systemd locks it out after 5 starts in 10 seconds with `Failed to start sh-supervisor.service:
Unit sh-supervisor.service is not loaded properly: start request repeated too quickly.` Fix the
setting in `supervisor.env`, then clear the lockout and start again:

```bash
sudo systemctl reset-failed sh-supervisor.service
sudo systemctl start sh-supervisor.service
```

## The control plane

`sh-control-plane.service` runs `packages/control-plane` on `127.0.0.1:8090`
(`SH_CONTROL_PLANE_HOST` and `SH_CONTROL_PLANE_PORT` in `control-plane.env`). It stores user
credentials in the **file** store (`SH_CREDENTIAL_STORE=file`) under `/var/lib/moca-control-plane`
(`SH_CREDENTIAL_DIR`, mode `0700`), encrypted under a key-encryption key (KEK). Its sessions live in
the same Redis as the supervisor's. `setup-vm.sh` does not wire Vault (`SH_CREDENTIAL_STORE=vault`),
the store for more than one host.

### The GitHub OAuth app

Login is GitHub's **device flow**: `mocactl login` prints a code, and the user types it at
`https://github.com/login/device`. The control plane needs one GitHub OAuth app and only its
**client id**. The device flow treats the app as a public client, so there is no client secret.

1. On GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth App** (or the same page
   under an organization's settings). Use any name. The homepage and callback URLs are required
   fields that the device flow never uses: put the repository URL in both.
2. On the app's page, tick **Enable Device Flow** and click **Update application**. It is off by
   default, and forgetting it is the most likely first-run failure. `mocactl login` then prints
   this, and the control plane's log carries the same fix:

   ```
   login failed: the control plane cannot log anyone in until its operator fixes it — the control plane's GitHub OAuth app has the device flow off (device_flow_disabled): tick Enable Device Flow on the app
   ```

3. Copy the **Client ID** (`Ov23li…` for a new app). Do not generate a client secret. A mistyped id
   ends the message instead with:

   ```
   GitHub knows no OAuth app with client id Ov23li… (20 chars) (Not Found): check SH_GITHUB_CLIENT_ID
   ```

   The message shows only the start and the length of the id, in case a secret was pasted by
   mistake.

4. Give the client id and the harness URL to the control plane. It starts only once it has both.
   Either pass them to the setup run (`sudo` drops the rest of the environment, so use `sudo env`):

   ```bash
   sudo env SH_GITHUB_CLIENT_ID=Ov23li... SH_PUBLIC_HARNESS_URL=http://127.0.0.1:8080 \
     ./deploy/vm/setup-vm.sh
   ```

   Or set `SH_GITHUB_CLIENT_ID=` and `SH_PUBLIC_HARNESS_URL=` in
   `/etc/serverless-harness/control-plane.env` and re-run `setup-vm.sh`. With only the client id,
   the script leaves the control plane stopped. A manual `systemctl restart` then boots it
   advertising no harness, and `mocactl doctor` fails at check 5.

The login asks for the `read:user` scope only. A user's subject is the **numeric** GitHub user id
(`github:<id>`), never the login name. GitHub's access token is used once, to read that id, and is
then dropped.

To make someone an admin (for example, to run `GET /v1/sessions?owner=…`), put their subject in
`SH_ADMIN_SUBJECTS` and restart the control plane. Roles are set at login, so the user must run
`mocactl login` again. `GET /v1/me` with the new token shows the role.

To log users in through your own identity provider instead of GitHub, see
[OIDC login](../oidc-login.md).

**Network.** The VM must reach `https://github.com` and `https://api.github.com` outbound. Each
user's browser must reach `https://github.com/login/device`. The laptop running `mocactl` talks only
to the control plane and the harness it advertises, never to GitHub.

**Who may log in.** Anyone with a GitHub account who can reach the control plane. Neither the OAuth
app nor the control plane has an allowlist: the SSH tunnel or the firewall allowlist in
[Reach it](#reach-it) is what limits who gets in. Each user sees only their own sessions (another
user's session answers 404). On the container tier, users still share sandbox containers. See
[Limits](single-vm-network-and-limits.md#limits).

### Secrets

The control plane's secrets live in `/etc/serverless-harness/credentials/` (directory `0700`, files
`0600`, owner root). Each unit loads its own with `LoadCredential=`, under the setting's name:

| File                        | Setting                        | Loaded by                       |
| --------------------------- | ------------------------------ | ------------------------------- |
| `session-token-private-key` | `SH_SESSION_TOKEN_PRIVATE_KEY` | control plane                   |
| `credential-kek`            | `SH_CREDENTIAL_KEK`            | control plane                   |
| `exchange-token`            | `SH_EXCHANGE_TOKEN`            | control plane _and_ supervisor  |
| `operator-inference-token`  | `SH_OPERATOR_INFERENCE_TOKEN`  | control plane, optional (below) |

The public half of the signing key is not a secret. It is the `SH_SESSION_TOKEN_PUBLIC_KEYS` line in
`supervisor.env`. If you also set any of the secrets as an env line, the unit refuses to boot, and
`setup-vm.sh` stops first, naming the line.

`setup-vm.sh` generates the secrets once, with `packages/control-plane/src/genkeys.ts`, and never
replaces one. To rotate a secret, delete its file and re-run the script, which restarts the running
units onto the new value.

- The private key and the `SH_SESSION_TOKEN_PUBLIC_KEYS` line are one keypair. Delete both, or the
  script stops on half a pair. A new keypair logs everyone out and re-wires `supervisor.env` as on
  first install, `SH_REQUIRE_AUTH=true` included.
- **A new KEK makes every stored credential unreadable.** If `credential-kek` is missing while
  `SH_CREDENTIAL_DIR` holds records, the script stops. Restore the KEK from a backup, or empty the
  store on purpose.

`LoadCredential=` keeps the secrets out of env files, out of `/proc/<pid>/environ` and out of child
processes' environments. It is not a uid boundary: all three units run as `harness`, and child
processes inherit `CREDENTIALS_DIRECTORY`, so a compromised `harness` process can read the control
plane's credentials.

### The operator-key fallback

With `SH_ALLOW_OPERATOR_FALLBACK=true` (off by default), a user who has stored no inference
credential spends the operator's key. Each such turn is audited as `operator_fallback_used`. The key
is the one secret `setup-vm.sh` does not create. Put it in its file yourself, set the fallback's
settings in `control-plane.env`, and re-run the script. It then installs a drop-in
(`sh-control-plane.service.d/50-operator-inference-token.conf`) that loads the file with
`LoadCredential=`. The script never reads the value.

```bash
sudo install -m 0600 /dev/null /etc/serverless-harness/credentials/operator-inference-token
sudoedit /etc/serverless-harness/credentials/operator-inference-token   # the key; mode is kept
sudoedit /etc/serverless-harness/control-plane.env
#   SH_ALLOW_OPERATOR_FALLBACK=true
#   A gateway token:        SH_DEFAULT_INFERENCE_ENDPOINT=https://<gateway>
#   An Anthropic API key:   SH_DEFAULT_INFERENCE_ENDPOINT=https://api.anthropic.com
#                           SH_OPERATOR_INFERENCE_HEADER=x-api-key
cd /opt/serverless-harness && sudo ./deploy/vm/setup-vm.sh
```

The control plane refuses to boot on a fallback that cannot work, and names the setting to fix
(`journalctl -u sh-control-plane` shows which):

- no token;
- no default endpoint;
- an Anthropic key on the Bearer header, or aimed at anything but `https://api.anthropic.com`;
- an `sk-ant-oat…` OAuth token. The fallback serves every user, and one Claude Pro or Max
  subscription must not. Users can store their own OAuth token as their own credential.

`setup-vm.sh` stops on:

- `SH_ALLOW_OPERATOR_FALLBACK=true` with no token file;
- a token file that is empty, a dangling symlink, or readable by anyone but its owner (not 0600 or
  0400; for a symlink, its target's mode);
- the token as a line in `control-plane.env`, in any spelling systemd accepts (indented, or with
  spaces around `=`);
- another drop-in that also loads `SH_OPERATOR_INFERENCE_TOKEN`, such as a hand-made
  `systemctl edit` `override.conf`. Delete that drop-in's `LoadCredential=` line and re-run.

To turn the fallback off, set `SH_ALLOW_OPERATOR_FALLBACK=false`. To remove the key too, delete the
file and re-run: the drop-in goes with it.

A session's credential is fixed when the session is created:

- A session started on the fallback keeps spending the operator's key, even after its user stores a
  credential. Only a new session picks up the user's credential. Turning the fallback off ends those
  sessions' turns with a message saying to start a new session.
- A session started on the user's own credential never moves onto the operator's key. If the user
  deletes that credential, the session's next turn is refused, naming it.

### Reach it

The control plane and the supervisor speak **plain HTTP**: Moca does not terminate TLS on the single
VM. A client needs two ports: the control plane (8090) and the harness it advertises
(`SH_PUBLIC_HARNESS_URL`, the supervisor on 8080). Choose one of two topologies.

**An SSH tunnel (the default).** Each user runs:

```bash
ssh -f -N -o ExitOnForwardFailure=yes -L 8090:127.0.0.1:8090 -L 8080:127.0.0.1:8080 <vm>
```

`-f` backgrounds the tunnel once both forwards are up, and `ExitOnForwardFailure` fails instead of
warning when a local port is taken. On the VM, set `SH_PUBLIC_HARNESS_URL=http://127.0.0.1:8080`. On
the laptop, run `mocactl --control-plane-url http://127.0.0.1:8090 …`. The harness URL is
advertised to everyone, so **every user must forward the same local port**.

An SSH account reaches every loopback service on the VM. That includes Redis, which has no password
and holds the session-ownership index, and the supervisor's unauthenticated admin listener on 8081.
Anyone who can write that index can take over another user's session. So give users who are not
operators an account that can forward the two ports and nothing else. Add this at the end of
`/etc/ssh/sshd_config`:

```
Match User user1,user2
  AllowTcpForwarding local
  PermitOpen 127.0.0.1:8090 127.0.0.1:8080
  AllowStreamLocalForwarding no
  AllowAgentForwarding no
  X11Forwarding no
  PermitTTY no
  ForceCommand /usr/sbin/nologin
```

**A cloud firewall allowlist.** Set `SH_CONTROL_PLANE_HOST=0.0.0.0` and
`SH_PUBLIC_HARNESS_URL=http://<vm-address>:8080`, and allow ports 8090 and 8080 from the users'
addresses only. Tokens and credentials then cross the network unencrypted.

The supervisor always listens on `0.0.0.0:8080`. With `SH_REQUIRE_AUTH=true`, every turn needs a
session token, but that does not replace the tunnel or the allowlist.

## Check it

On the VM:

```bash
curl -s 127.0.0.1:8090/readyz
```

From a laptop, through the tunnel:

```bash
mocactl --control-plane-url http://127.0.0.1:8090 login
mocactl --control-plane-url http://127.0.0.1:8090 doctor
```

`doctor` stops at its first failure. "Logged in" is check 3, "inference credential present" is
check 4, and "harness trusts this control plane" is check 7. Add an inference credential with
`/credentials` in `mocactl`, then run `doctor` again.

To check the wiring without a GitHub login, mint an API token on the VM with the control plane's
own signing key. The key stays in its root-only file, and the output goes to stdout only:

```bash
cd /opt/serverless-harness/packages/control-plane
sudo node --import tsx --input-type=module <<'EOF'
import { readFileSync } from 'node:fs';
import { makeSigner } from './src/token.ts';
const s = makeSigner(readFileSync('/etc/serverless-harness/credentials/session-token-private-key', 'utf8'));
const sub = 'demo:1', ttlSeconds = 3600, now = Math.floor(Date.now() / 1000);
const apiToken = s.mint({ sub, tenant: sub, roles: [], scope: ['api'], ttlSeconds, now });
const auth = { apiToken, subject: sub, roles: [], expiresAt: now + ttlSeconds, controlPlaneUrl: 'http://127.0.0.1:8090' };
process.stdout.write(JSON.stringify(auth) + '\n');
EOF
```

That line is a complete `mocactl` login cache. `expiresAt` is in epoch **seconds**, and
`controlPlaneUrl` must equal the `--control-plane-url` you pass. Save it on the laptop as
`mocactl/auth.json` under `$XDG_CONFIG_HOME` (default `~/.config`), mode 0600:

```bash
mkdir -p -m 0700 "${XDG_CONFIG_HOME:-$HOME/.config}/mocactl"
(umask 077 && cat > "${XDG_CONFIG_HOME:-$HOME/.config}/mocactl/auth.json")   # paste, then Ctrl-D
```

A hand-minted cache has no refresh token. It works until its `expiresAt`, then asks for
`mocactl login`. Use the device flow for a login that renews itself.

## A research turn: curl and git in the sandbox

This turn shows that the agent's tools reach the internet from a sandbox. A container sandbox has
open outbound access: any host, any port, with no proxy and no allowlist (see
[Sandbox network and limits](single-vm-network-and-limits.md)). The sandbox image includes `git`,
`curl` and CA certificates, and `HOME` is a writable `/home/sandbox`, so `git config --global`
works.

The agent sees only the last 2000 lines or 50 KB of a command's output. So the prompt asks it to
save a file with `curl -o` and read it with `grep` or `head`, rather than print it. Use this prompt
with `mocactl run` or the interactive UI:

```text
This is a research task. Use your bash tool for every step, and do not answer from memory.
1. Run: git clone --depth 1 https://github.com/rossoctl/moca /workspace/research-demo/moca
2. Run: curl -fsSL -o /workspace/research-demo/node-releases.json https://nodejs.org/dist/index.json
   The file is large: do not print it. Read what you need from it with head, grep or python3.
3. Find the commit the clone checked out, and the newest Node.js release in the fetched file (its
   first entry) with its release date.
Reply with one short paragraph saying what you found, then end with exactly these three lines:
COMMIT=<the first 12 characters of the commit hash>
NODE_VERSION=<the version, for example v1.2.3>
NODE_DATE=<its date, YYYY-MM-DD>
```

Neither answer can come from a model's memory: the repository's HEAD changes with every merge, and
the newest Node.js release changes every few weeks. Check them with
`git ls-remote https://github.com/rossoctl/moca HEAD` and https://nodejs.org/dist/index.json.

`git clone` refuses a destination that already exists. To run the prompt again on the same
container, remove `/workspace/research-demo` first (for example
`sudo podman exec sh-sandbox-0 rm -rf /workspace/research-demo`, on each container), or change the
directory name in the prompt.

The prompt writes to an absolute path, `/workspace/research-demo`, which every session on the same
container shares. A second user whose turn lands on that container can see the first user's
directory. See [Limits](single-vm-network-and-limits.md#limits).

**The automated check.** `deploy/vm/research-smoke.sh` runs that prompt as a freshly minted user, in
a per-run directory. It passes only if:

- `git clone` and `curl -o` both appear in the turn's `tool_use` frames and succeed;
- the answer's three values equal what the **sandbox's own copy** of the fetched files says;
- the control plane's audit shows that the intended credential was spent.

Run it on the VM, as root, on a host with container sandboxes. It refuses to run while a microVM
worker is in the pool, because a microVM reaches only an allowlist of hosts
([Guest egress](microvm-operations.md#guest-egress)).

```bash
# The user's own credential, from a root-only file holding exactly one line, the key alone (an
# sk-ant-api… key goes as x-api-key to https://api.anthropic.com; anything else as Bearer to
# RESEARCH_ENDPOINT):
sudo install -m 0600 /dev/null /root/inference-key && sudoedit /root/inference-key
cd /opt/serverless-harness
sudo VM_RESEARCH_SMOKE=1 RESEARCH_CREDENTIAL_FILE=/root/inference-key ./deploy/vm/research-smoke.sh
sudo VM_RESEARCH_SMOKE=1 RESEARCH_CREDENTIAL_FILE=/root/gw-token \
  RESEARCH_ENDPOINT=https://<gateway> ./deploy/vm/research-smoke.sh
# Or no credential of its own, on the operator-key fallback ("The operator-key fallback", above):
sudo VM_RESEARCH_SMOKE=1 RESEARCH_USE_OPERATOR_FALLBACK=1 ./deploy/vm/research-smoke.sh
```

Afterwards it deletes its credential, session and fetched files (`KEEP=1` keeps them), and removes
its minted user's empty record from the file credential store. A record that still holds a
credential is kept and reported. A failed run keeps its SSE transcript in the directory it names.

## Tear it down

There is no uninstall script. These steps undo what `setup-vm.sh` installs, in reverse order.
Step 4 deletes every session and every stored credential for good: back up first (see
[Redis backup and recovery](../day-2/redis-backup-recovery.md)) if you may want them.

Tested on Ubuntu 24.04, 2026-11-19.

1. **Stop and remove the units.** The firewall unit has no stop action, so step 2 removes its table.

   ```bash
   sudo systemctl disable --now sh-supervisor.service sh-control-plane.service sh-relay.service \
     moca-sandbox-firewall.service
   sudo rm -f /etc/systemd/system/sh-supervisor.service /etc/systemd/system/sh-control-plane.service \
     /etc/systemd/system/sh-relay.service /etc/systemd/system/moca-sandbox-firewall.service
   sudo rm -rf /etc/systemd/system/sh-control-plane.service.d   # the credential drop-ins, if any
   sudo systemctl daemon-reload
   ```

   If you installed the microVM tier, uninstall it first ([MicroVM tier](microvm-tier.md#uninstall)).

2. **Remove the sandbox firewall table:** `sudo nft delete table inet moca_sandbox`.

3. **Remove the containers and the sandbox network.** The sandboxes are `sh-sandbox-0` up to
   `sh-sandbox-<SH_SANDBOX_COUNT - 1>` (two by default):

   ```bash
   sudo podman rm -f sh-redis sh-sandbox-0 sh-sandbox-1
   sudo podman network rm moca-sandbox
   ```

   Podman's own firewall tables (`ip nat` and `ip filter`, with netavark's `NETAVARK_*` chains) stay.
   They hold no Moca rule; leave them to podman.

4. **Delete the data.** Redis's named volume holds every session. The control plane's file store
   (`SH_CREDENTIAL_DIR`, by default `/var/lib/moca-control-plane`) holds every stored credential:

   ```bash
   sudo podman volume rm moca-redis
   sudo rm -rf /var/lib/moca-control-plane
   ```

5. **Delete the configuration and secrets:** `sudo rm -rf /etc/serverless-harness` (the env files,
   the relay token, the control plane's keys and `moca-sandbox.nft`).

6. **Optionally, remove what was there before the install:** the `harness` user
   (`sudo userdel harness`), the checkout (`/opt/serverless-harness` by default), and the images
   (`sudo podman rmi ghcr.io/rossoctl/moca-remote-worker:latest docker.io/valkey/valkey:9-alpine`).
   Older pulls of the sandbox image are left untagged, and `rmi` by tag does not reach them:
   `sudo podman images --filter dangling=true` lists them, and `sudo podman rmi <image id>` removes
   one (`sudo podman image prune` removes every untagged image on the host, Moca's or not).
   `setup-vm.sh` also enabled `podman-restart.service`, which other containers may rely on: leave
   it enabled unless nothing else uses it.

When you are done, `systemctl list-units 'sh-*'`, `sudo podman ps -a` and
`sudo nft list tables` show no Moca unit, container or table.
