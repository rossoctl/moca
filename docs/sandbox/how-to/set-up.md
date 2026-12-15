---
sidebar_position: 1
---

# Install, log in and bring a repository up

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

This page covers the setup tasks beyond the [quickstart](../../get-started/sandbox-quickstart.md):
installing or upgrading `mocactl`, picking a template and a lifetime, working in several
worktrees, and moving to another deployment. For one piece of work end to end, through commit and
pull request, see [From `sbx up` to a pull request](sbx-up-flow.md).

## Install or upgrade mocactl

You need Node.js 22 or later and `git`. The installer writes `mocactl` to `~/.local/bin`, and
running it again upgrades to the latest release:

```bash
curl -fsSL https://raw.githubusercontent.com/rossoctl/moca/main/scripts/install-mocactl.sh | sh
```

To install the newest build of `main` instead, set `MOCACTL_VERSION=edge`; a release tag such as
`v0.12.0` pins one. To check the install:

```bash
mocactl --version
mocactl sbx --help
```

`mocactl sbx --help` starts with `An sbx sandbox is a workspace on the sandbox service`. If it
prints mocactl's general `usage:` list instead (and a bare `mocactl sbx` says
`unknown command "sbx"`), your `mocactl` predates v0.7.0: run the installer again.
Skip the installer's closing hint about `SH_CONTROL_PLANE_URL`: `mocactl sbx` does not use it.

## Log in

```bash
mocactl sbx login --control-plane-url https://<api host>
```

Open the link it prints and enter the code. `mocactl` keeps the URL, so this is the only command
that needs it. If it says the account `is not enrolled`, send the account it names
(`github:<id>`, or `oidc:…` on a deployment with single sign-on) to whoever runs the deployment.
On a deployment that enrolls by group, ask to be added to the group, then log in again. To end the
login, run `mocactl sbx logout`.

## Bring a repository up with a template or a lifetime

`mocactl sbx up` uses the `default` template. To see the others, and pick one:

```bash
mocactl sbx templates list
mocactl sbx up --template <id>
```

A sandbox ends after 7 days without use, by default. To choose another lifetime, between 1 hour
and the deployment's maximum ([Limits](../concepts/limits.md#lifetime)):

```bash
mocactl sbx up --lifetime 36h
```

Check what you got with `mocactl sbx get`, which shows the template, the build it was created from
(with its memory and vCPUs), and the lifetime.

Both flags apply only when `up` creates the sandbox. On a repository whose sandbox already
exists:

- `--lifetime` is ignored, with a warning:

  ```text
  sbx up: sbx-bd91ae38eb94c6bb465ae9a593 keeps its 7 d lifetime; --lifetime applies only to a new sandbox
  ```

- `--template` naming another template stops `up`: pull the sandbox's work, `mocactl sbx rm` it,
  and run `up --template <id>` again.

## Work in several worktrees

A sandbox belongs to one working tree. Another clone, or another `git worktree` of the same
repository, gets its own sandbox at its first `up`, so two agents in two worktrees never share
one tree. Each counts toward your cap of live sandboxes ([Limits](../concepts/limits.md#how-many)),
which `mocactl sbx quota` shows. At the cap, `up` and `create` are refused
(`at most N live sandboxes per user`): `mocactl sbx list` shows yours, and `mocactl sbx rm <id>`
deletes one you are done with.

## Move to another deployment

Every command except `login` uses the deployment the repository's sandbox was created on. After
you log in to a new one, run `up` in each repository. `up` sees that the old deployment has no
login on this machine, creates a sandbox on the new one, and binds the repository to it. Work you did not pull from the old sandbox
stays on the old deployment.

```bash
mocactl sbx login --control-plane-url https://<new api host>
mocactl sbx up
```

To use a deployment for one shell only, set `MOCACTL_SBX_URL=https://<api host>`.

Tested on a Moca Sandbox deployment at v0.12.0 with mocactl from main, 2026-12-09: install, both
`--lifetime` cases, `MOCACTL_SBX_URL`. Moving to another deployment is _(unverified)_.
