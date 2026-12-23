---
sidebar_position: 8
---

# Make a template from a container image

> **Preview.** Self-serve templates are implemented but not yet declared Stable; interfaces
> and limits may change. Known limits: [Limits](../concepts/limits.md).

You have a container image with the tools you want, and you want sandboxes that start from it.
This page takes you from that image to a working **template**, one step at a time, with one worked
example: `python:3.12-slim`. Nobody approves it: the deployment's policy admits or refuses your
template, and a KVM host builds it and checks it in a real microVM. What a template, a build and
a tag are is in [Templates, builds and activation](../concepts/templates.md).

## 1. What you need

- **A login** to Moca Sandbox as an enrolled user, and `mocactl`
  ([Install, log in and bring a repository up](set-up.md)).
- **A deployment with a template store.** Without one, `mocactl sbx policy` answers
  `400 invalid_request`: you can use the templates your operator provides, but not make your own.
- **A registry the policy allows**, to push your image to. See what yours allows:

  ```bash
  mocactl sbx policy
  ```

  The `Images` section lists them. The default policy allows the common public registries
  (`docker.io`, `ghcr.io`, `quay.io`, `mcr.microsoft.com`, `gcr.io`, `registry.k8s.io`,
  `public.ecr.aws`, `registry.access.redhat.com`, `icr.io` and `cgr.dev`), but your deployment's
  list may be shorter. An image from a registry it does not list is refused (rule `registry`)
  until an admin adds it. A registry may also admit only some repositories (rule
  `registry.repository`): ask an admin if yours is not among them.

  Write the image with its registry host: `docker.io/library/python@sha256:…`, not
  `library/python@sha256:…`. One exception: `without a registry host` in the list means your
  operator's own registry, and only an image that lives there may be written with no host. If a
  `registry` refusal suggests dropping the host, do so only for an image in that registry: for
  any other registry, the host-less form names a different image.

- **Room in your quota.** `mocactl sbx quota` shows each quota and how much of it you use:

  ```bash
  mocactl sbx quota
  ```

  A new template needs a free `templates` slot, a free `buildsQueued` slot and, for a new id, a
  free `owned` slot (the ids you own in any status, failed, cancelled and retired ones included)
  ([the defaults](../reference/templates-api.md#quotas)).

- **A memory allowance**, which an admin gives you. `mocactl sbx quota` shows it as
  `memory U of L MiB (source)`. Each active build of your templates costs its `guest_ram_mb` plus
  128 MiB, so activating this page's example needs 4224 MiB free. With less, the build registers,
  but its activation is refused `429 quota_exceeded` (`quota: memory`). At an allowance of 0 the
  create itself is refused `403 templates_not_enabled`: ask an admin for one. With no `memory`
  line, no allowance applies on your deployment.

- **On a deployment without template auto-install, an operator** to install your build's worker
  once it registers ([step 6](#6-activate-it-and-try-it)).

Your image must be pinned by digest in the spec: `repository@sha256:<64 hex>`, never a tag.

## 2. Pick a profile

The **profile** you name is the gate your template must pass. `mocactl sbx policy` lists the ones
your deployment has, each with its size limits and whether it allows egress.

| You want                                              | Profile                          | You bring                                |
| ----------------------------------------------------- | -------------------------------- | ---------------------------------------- |
| A toolchain or an app, available quickly              | `base` (the default)             | the image and a spec                     |
| Moca to hold the template to a test result you proved | `general-self`, `benchmark-self` | a gate record too, from the general gate |
| A benchmark image your deployment curates             | `benchmark`                      | a gate record an admin already trusts    |

Most templates use `base`, and the rest of this page does. With the default policy, `base` allows
a guest of up to 16384 MiB and 8 vCPUs. For the gated profiles,
[The image gate and its rules](../reference/image-gate.md) says how to make the record, what the
gate checks, and how to fix each rule.

## 3. Make the image moca-ready

A sandbox's VM boots your image's root filesystem, read-only, with no container runtime. Most
published images need a small layer on top first. Check:

- [ ] **`/etc/hosts` maps `localhost`.** A container runtime writes this file when a container
      starts, so an image often ships an empty one, and nothing in the guest writes it. Every
      build checks it, whatever the profile. A missing file, or no `127.0.0.1 localhost` or
      `::1 localhost` line, warns in the build log. A symlinked `/etc/hosts` fails the build with
      `image_refused`.
- [ ] **The guest agent's tools are there:** `bash`, `ls`, `cat`, `base64` and `file`. Slim images
      often lack `file`.
- [ ] **Every tool your spec's `tools` lists is there.** The build refuses an image missing one.
- [ ] **`git` is there, if you will use `sbx up` or `sbx push`** with this template. Slim images
      often lack it; an image with git also needs a git identity (below).
- [ ] **`ca-certificates` is installed.** The example below uses egress (`egress: true`), and HTTPS
      clients in the guest need the system trust store.
- [ ] **Every tool runs from the guest's fixed `PATH`** ([below](#what-your-image-gets-in-the-guest)):
      an `ENV PATH` in the image is not applied. Put a tool under `/opt` there with a relative link
      (`ln -s ../../../opt/foo/bin/foo /usr/local/bin/foo`) or a small wrapper script: an absolute
      link fails the build's tools check. Name none `agent`: the build replaces
      `/usr/local/bin/agent`.
- [ ] **It is built for `linux/amd64`.**

For `python:3.12-slim`, put this `Containerfile` beside a `hosts` file:

```dockerfile
FROM docker.io/library/python:3.12-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends file ca-certificates >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY hosts /etc/hosts
```

`hosts` holds exactly these two lines, tab-separated:

```text
127.0.0.1	localhost
::1	localhost ip6-localhost ip6-loopback
```

Build it, push it to an allowed registry (`registry.example.com` stands for yours), and keep the
digest the registry gives it:

```bash
podman build --platform linux/amd64 -t registry.example.com/me/python-moca-min:1 .
podman push --digestfile digest.txt registry.example.com/me/python-moca-min:1
cat digest.txt     # sha256:<64 hex>
```

### What your image gets in the guest

The build takes only your image's files. Its container config (`ENV`, `ENTRYPOINT`, `CMD`, `USER`,
`WORKDIR`) is not applied. Every command runs:

- **In `/workspace`**, a disk of the spec's `workspace_mb` (2048 MiB by default; on a
  cloud-hypervisor host, a shared directory instead), and the only path kept from one command to
  the next in the default `per-exec` mode.
- **As root**, or, in a [lease mode](lease-mode.md), as the unprivileged user `sbx` with
  `HOME=/tmp/sbx-home` (a tracked process as its own user `sbxp<n>`, with
  `HOME=/tmp/sbx-proc/<uid>`).
- **With `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`**. A tool elsewhere
  runs by its full path only.
- **With the egress proxy settings** (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`), and `GH_TOKEN` and
  `GITHUB_TOKEN` set to an inert placeholder, so clients try to authenticate; the host may swap in
  your real credential over egress. No locale (`LANG`) is set.
- **With `HOME=/`** on the read-only root, unless the spec's `guest_home` names a writable one
  under `/tmp`. Give one, or set the tool's own variables, if it writes `~/.cache`, `~/.config`
  or `~/.npm`.

Besides `/workspace`, only `/tmp` and `/var` are writable. `/tmp` is a `tmpfs`; `/var` is your
image's `/var` with a `tmpfs` over it. Both start fresh in every VM, and what is written there
takes guest memory (`guest_ram_mb`). Install packages into `/workspace`
([Limits](../concepts/limits.md)).

**If your image has git, it needs a git identity**, or the build fails its identity check. Set
one in the image's system config (`git config --system user.name …` and `user.email`), which
every command sees. An identity set with `git config --global` (in `/root/.gitconfig`) applies
only with `guest_home` and `"guest_home_gitconfig": true`, and only where `HOME` is that
`guest_home`. The check runs as root, outside a lease, so such an identity passes the build and
still fails in a lease mode, whose `HOME` starts empty. An image that refuses commits on purpose
sets `"skip_git_identity_check": true` instead, which needs a gate record showing commits refused
([rule `X12`](#8-when-a-create-is-refused)).

## 4. Write the spec

Save this as `my-python.json`, with your image and its digest in `image`:

```json
{
  "id": "my-python",
  "image": "registry.example.com/me/python-moca-min@sha256:<64 hex>",
  "guest_ram_mb": 4096,
  "vcpus": 2,
  "egress": true,
  "seed": "",
  "probe": {
    "cmd": "python3 -c 'import sys; print(sys.version_info[:2])'",
    "timeout_s": 60,
    "expect_rc": 0,
    "expect": ["^\\(3, 12\\)$"]
  },
  "description": "Python 3.12",
  "tools": ["bash", "python3"]
}
```

Field by field:

- **`id`**: the name you and others ask for. Lower-case letters, digits and dashes, starting with
  a letter or digit, at most 31 characters. It stays the same across new builds.
- **`image`**: your image, pinned by digest. No tag beside the digest.
- **`guest_ram_mb`**, **`vcpus`**: the VM's memory in MiB (at least 128) and its vCPUs (1 to 32),
  within your profile's limits. They are fixed in the build.
- **`workspace_mb`** (optional): the size of the sandbox's `/workspace` in MiB, 256 to 65536 and
  within your profile's limit (default 2048). It is fixed in the build too.
- **`egress`**: `true` (the example's setting) gives the sandbox the KVM host's allowlisted egress:
  the hosts the operator allows, not the open internet. It needs `ca-certificates` in the image.
  `false` gives the sandbox no network at all.
- **`seed`**: a bash command that fills a new sandbox's empty `/workspace` (a `git clone`, say), or
  `""` for none.
- **`probe`**: the build's own check, run in a microVM restored from the new snapshot, after the
  seed. It passes when `cmd` exits `expect_rc` within `timeout_s` seconds and its output matches
  every extended regex in `expect`. Here it proves Python 3.12 runs in the guest.
- **`description`**: what others read in the template list. It must not be empty.
- **`tools`**: the tools your template carries, as the list shows them. Each must be in the image.

More sample specs are in
[the onboarding examples](../../../deploy/sbx/template-onboarding/examples) in the Moca
repository.

**Leave `skip_git_identity_check` out.** An image with no git passes the git identity check by
itself. Setting the skip needs a gate record, under every profile (rule `X12`).

## 5. Check it, create it, follow the build

A dry run reads the policy and runs the checks that need only your inputs. Nothing is created:

```bash
mocactl sbx templates create --spec my-python.json --profile base --dry-run
```

```text
my-python: passes the local checks (base)
```

Whether your registry is allowed, and your quota, only the server decides. Create it:

```bash
mocactl sbx templates create --spec my-python.json --profile base
```

```text
my-python b-<handle> queued
```

Then follow the build. A host claims it, builds the snapshot and runs your probe:

```bash
mocactl sbx templates follow my-python
```

It says each status it passes (`queued`, `building`, `probing`, `built`), and exits 0 once the
build is `registered`, printing the build's id (`sha256:…`) and its `default` tag. While it is
`queued`, it says why when no host can take it yet: no build host has reported, every one is low
on disk, or every one is busy. The first two need your operator. It exits 1 on any other end
(`failed`, a cancel, `rejected` or `retired`), with the reason, and 5 past its timeout (3600 s by
default).

## 6. Activate it and try it

A host-built template's worker runs only while someone holds an **activation lease** on it. Take
one, and wait until it is active:

```bash
mocactl sbx templates activate my-python --wait
```

```text
my-python sha256:<64 hex> active, leased until <time>
```

While it waits, it says why (queued at a position, no slot, memory). Then create a sandbox from
it, and run something:

```bash
mocactl sbx create --template my-python --seed
mocactl sbx run --sandbox <sandbox id> -- python3 --version
```

`--seed` runs the build's seed as the sandbox's first command; with `"seed": ""` there is nothing to
run. In a git repository, `mocactl sbx up --template my-python` brings the repository up in a
sandbox of your template instead; `sbx up` and `sbx push` need git in the image.

**The first activation may install the worker.** On a deployment with template auto-install,
the host that built your template installs its worker the first time a lease wants it, and nobody
has to act. While it does, `activate --wait` says:

```text
my-python: waiting: activating: its host is starting its worker
```

If the install fails, the wait goes on, and the host retries on its own:

```text
my-python: waiting: unavailable: installing its worker failed; the host tries again every 5 minutes
```

If it still says that after a few retries, tell an admin: something on the host needs fixing.

**If `activate --wait` stops with _its worker is not installed on its host_**, your deployment has
no auto-install (an operator installs each build's worker: tell one, with the template id), or
your build was registered before auto-install was turned on. For the second case, retire the old
build (`mocactl sbx templates retire my-python --build <build id>`), then create it again: the host
installs the new build's worker. _Its worker failed to start_ needs an operator to look at the
host.

**If `activate --wait` stops with _every host holding it reports its memory file is not the
guest's size_**, waiting won't fix it, and a new build does; `mocactl sbx templates show my-python`
reads `unavailable (memfile_mismatch)` in that build's row. Retire the build and wait for it
(`mocactl sbx templates retire my-python --build <build id> --wait`), then create it again. A
create with the same image and spec while that build is registered answers that build, and one
sent before the retire has finished is refused `T.unique`.

When you are done, release the lease (`mocactl sbx templates deactivate my-python`), and delete
the sandbox (`mocactl sbx rm <sandbox id>`). To remove the template for good, retire it once no
sandbox runs on it (else `409 build_in_use`):

```bash
mocactl sbx templates retire my-python --wait
```

Its host stops the worker at its next poll, which frees your memory allowance, and removes the
worker and its snapshot 10 minutes after the build's last sandbox ended. `--wait` returns then.

## 7. Make it available to others

**A new template is visible to everyone on the deployment by default** (`deployment` visibility):
every user sees it in `mocactl sbx templates list`, and can activate it and create sandboxes from it.
To keep it to yourself, create it with `--visibility private`, or change it later:

```bash
mocactl sbx templates edit my-python --visibility private
mocactl sbx templates edit my-python --visibility deployment
```

Other users name it like you do: `my-python` is the build the `default` tag names. A template's
first registered build takes `default`, and a later build does not move it. When a new build is
ready for everyone, move the tag with `mocactl sbx templates tag my-python default --build <build id>`
([Manage your templates](templates.md) covers updates and retiring).

**The exception: a self-attested template stays private.** A template built on `general-self` or
`benchmark-self` with your own gate record is yours alone. Making it `deployment`-visible is
refused `409 self_attested` until an admin trusts its gate record, and then it may be shared.

## 8. When a create is refused

A create the policy refuses is `422 policy_refused`, and names the first rule it failed. Nothing
is created. The common ones:

| Rule                  | What it means                                 | What to change                                                                                                                     |
| --------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `registry`            | the image's registry is not in the policy     | push to a registry `mocactl sbx policy` lists; for your operator's own, write the image with no registry host, as the refusal says |
| `registry.repository` | that registry admits only listed repositories | ask an admin to list yours                                                                                                         |
| `M1`                  | the image is not pinned by digest             | write `repository@sha256:<64 hex>`, with no tag                                                                                    |
| `M7.id`               | the id is not well formed                     | lower-case letters, digits and dashes, at most 31 characters                                                                       |
| `envelope`            | the size is outside the profile's limits      | fit `guest_ram_mb`, `vcpus` and `workspace_mb` to the profile (`mocactl sbx policy`)                                               |
| `X12`                 | `skip_git_identity_check` with no gate record | drop the field                                                                                                                     |

On a gated profile (`general-self`, `benchmark-self`, `benchmark`), the create also checks the gate
record and the spec against the `X` rules (`X1`, `X1.offline`, `X10`, `X11`, `X14`, `X15` and the
rest): each, with what to change, is in
[The image gate and its rules](../reference/image-gate.md#the-create-time-rules-for-a-gated-create),
and so is what to do when the gate itself refuses your image.

Other refusals:

- `429 quota_exceeded`: a quota is full (`mocactl sbx quota`).
- `409 template_exists`: the id is someone else's (`404 template_not_found` when that template is
  private).
- `503 no_build_host`: the deployment has no host that builds templates. Ask your operator.
- A build that fails later, on the host, is `failed` with a reason:
  - `image_refused` (step `image`): the build's light image check refused the image, and says
    why. Today that is no `/etc`, an `/etc` that is an absolute symlink or resolves outside the
    image, or an `/etc/hosts` that is a symlink or not a regular file. Fix the image as the
    moca-ready list above says.
  - `probe_failed`: the probe printed something else. Match its output exactly, and check the
    moca-ready list above.
  - `pull_failed` (step `pull`): the host could not pull the image. Check that it is public, or
    that the deployment may pull it.
  - `leak_refused`: the template record or manifest names the deployment's own registry. Name the
    image without its registry.
  - `spec_refused` (step `spec`): the host refused the spec. Fix the spec, as the spec rules above
    say.
  - `disk_floor`, `bound_refused` (step `bound`: the build host cannot hold the build's VMs to a
    memory bound), `build_failed` or `agent_error`: a problem on the host. Tell your operator.
- A build also warns in its log, without failing, when the spec has no `guest_home` or the
  image's `/etc/hosts` does not map `localhost`.
- A build `rejected` at registration with rule `W.id` was built by a host that is not set up to
  install workers itself. Tell an admin, and once the host is fixed, create it again.

Every rule id and error code is in the [Template API](../reference/templates-api.md#policy-rule-ids).

## Next

- [Manage your templates](templates.md): new builds, tags, retiring and your memory allowance.
- [Run a long job](work-with-a-sandbox.md#run-a-long-job): one command runs for at most 14
  minutes by default. A longer job runs as a tracked process in `lease+processes` mode, for up to
  4 hours plus the grace by default, or as steps that save their progress under `/workspace`.
- [Templates, builds and activation](../concepts/templates.md): build statuses, readiness and
  leases.
- [Template API](../reference/templates-api.md): the routes, error codes, rule ids and quotas.
- [The image gate and its rules](../reference/image-gate.md): the gate record the gated profiles
  need, and every rule it and the create check.

Tested on a Moca Sandbox deployment at v0.12.0 with mocactl from main, 2026-12-09: steps 4 to 6
with a moca-ready Python 3.12 image already pushed. Building and pushing the image (step 3) is
_(unverified)_.
