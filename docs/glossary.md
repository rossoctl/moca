---
sidebar_position: 11
---

# Glossary

The terms Moca's docs use, with one meaning each. Where one word names several things, its entry
says which is which.

## Moca and Moca Sandbox

**Moca** is the project. **Moca Sandbox** is how you use it: your coding agent stays on your
machine, and each command it runs goes to a fresh microVM, through `mocactl sbx`. Moca Sandbox is
deployed as a [control plane](#control-plane) on the `sandbox` route profile, the [relay](#relay),
Redis and KVM hosts running `microvm-worker`; see
[Install Moca Sandbox](operate/sandbox-service/install.md).

## size envelope

In Moca Sandbox's template policy, the memory, CPU and workspace limits a
[policy profile](#profile) allows a template
([The image gate and its rules](sandbox/reference/image-gate.md)).

## gate record

In Moca Sandbox, a file that says a template's image environment works, sent with a template create
on a gated policy profile. See [The image gate and its rules](sandbox/reference/image-gate.md).

## worker

The `microvm-worker` process on a KVM host. It dials out to the [relay](#relay) and runs each
command it is sent. A **template worker** is the worker that serves one template build's
sandboxes.

## sandbox

A workspace on Moca Sandbox, made from a [template](#template-build-and-tag), where a coding
agent's commands run in isolated VMs. You create and use one with `mocactl sbx`. Its files persist
in `/workspace` between commands.

## lease

Two different things:

- **[Activation lease](#activation-lease):** keeps a template build's worker running on a host.
- **Lease mode:** a [sandbox mode](#sandbox-mode) that keeps one sandbox's VM between its
  commands.

## activation lease

On a Moca Sandbox deployment with template host agents, a build's worker runs only while someone
holds an activation lease on it: `mocactl sbx templates activate` takes or renews one, and when the
last lease is released (`deactivate`) the worker drains and stops, after the host's idle grace. Not
the same as lease mode.

## sandbox mode

How a sandbox from `mocactl sbx` runs its commands: `per-exec` (the default, a fresh VM per
command), `lease` (the guest is kept between commands) or `lease+processes` (tracked processes
outlive a command too). The deployment decides which modes users may pick; see
[Keep a guest between commands](sandbox/how-to/lease-mode.md).

## relay

The sandbox relay routes each `Exec` call to the worker that serves the sandbox, over the outbound
`Attach` gRPC stream the worker opened, and records connected workers in Redis. Workers attach to
one port; callers such as `mocactl sbx` use `SandboxExec` on a separate listener.

## control plane

The service that handles login, enrollment, sandboxes, templates and stored credentials. `mocactl`
is its terminal client. Moca Sandbox runs it on the `sandbox` **route profile**
(`SH_ROUTE_PROFILE=sandbox`).

## profile

Three different things:

- **Route profile:** which routes a control plane serves (`SH_ROUTE_PROFILE`). Moca Sandbox uses
  `sandbox`; see [control plane](#control-plane).
- **Policy profile:** in Moca Sandbox, a named set of template rules (`base`, `general-self`,
  `benchmark-self`, `benchmark`) a template create must pass, named with `--profile` on
  `mocactl sbx templates create`.
- **`mocactl` profile:** a second login on one machine, with its own config and tokens
  (`mocactl --profile NAME`, or `MOCACTL_PROFILE`). Inside `mocactl sbx`, use the environment
  variable, because there `--profile` names a policy profile.

## template, build and tag

A **template** is what a sandbox from `mocactl sbx` is made from (`mocactl sbx templates list` lists
them). A **build** is one immutable snapshot of a template; a new build does not change the
sandboxes made from an earlier one. A **tag** names a registered build (`ID:TAG`, or `ID@BUILD` for a
build itself); `default` is the tag used when none is given, and it cannot be removed. See
[Templates, builds and activation](sandbox/concepts/templates.md).

## memory allowance

In Moca Sandbox, the memory (in MiB, `memoryMib` in your quota) that the active builds of the
templates you own may hold at once, whoever uses them. An admin grants it; without one you cannot
make templates. See [Your memory allowance](sandbox/concepts/templates.md#your-memory-allowance).

## subject

The identity a login maps to, written `github:<numeric GitHub user id>` or `oidc:<provider sub>`.
`SH_ADMIN_SUBJECTS` and `SH_ALLOWED_SUBJECTS` take subjects; a user who is not enrolled is told
their own subject by `mocactl sbx login`. See
[Users, enrollment and roles](reference/users-and-roles.md).

## Names with a historical prefix

Some names keep the project's historical prefix: the `SH_*` variables, and the directory
`/etc/serverless-harness`, which holds, for example, the egress proxy's settings
(`/etc/serverless-harness/moca-egress.env`).
