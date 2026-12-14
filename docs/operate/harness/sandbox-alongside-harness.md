---
sidebar_position: 17
title: Moca Sandbox alongside Moca Harness
description: Run Moca Harness sessions and Moca Sandbox sandboxes on one control plane (the combined profile), share a KVM host between them, and pin a session to a template build.
---

# Moca Sandbox alongside Moca Harness

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Limits operators must know](../sandbox-service/runbook.md#9-limits-operators-must-know).

This page collects what only matters when Moca Sandbox and Moca Harness run together: one control
plane for sessions and sandboxes (`SBX_PROFILE=combined`), a KVM host that runs workers for both,
and Moca Harness sessions pinned to a template build. A plain Moca Sandbox deployment needs none of
it; its pages are [Install Moca Sandbox](../sandbox-service/install.md),
[Moca Sandbox settings](../sandbox-service/settings.md) and
[the runbook](../sandbox-service/runbook.md).

## One control plane for sessions and sandboxes

| Variable      | Default | Rule                                                                                        |
| ------------- | ------- | ------------------------------------------------------------------------------------------- |
| `SBX_PROFILE` | sandbox | `combined`: one control plane for Moca Harness sessions and sandboxes (this section, below) |

`SBX_PROFILE=combined` deploys `deploy/k8s/overlays/ocp-combined` instead of `ocp-sbx`: the control
plane on the `combined` route profile, serving Moca Harness sessions (the supervisor and its Route)
and sandboxes from one template store, so a session and a sandbox can run on the same build under
one activation lease.

**Use a namespace of its own,** not one that already runs Moca Sandbox. The run refuses, before
applying anything, a namespace whose `moca-mu1` holds `SH_JANITOR_TOKEN` but no
`SH_EXCHANGE_TOKEN`, or that has the `sbx-api` Route, unless `SBX_CONVERT_TO_COMBINED=1` says the
conversion is meant. It needs, beside the inputs in [Moca Sandbox settings](../sandbox-service/settings.md):

    SBX_PROFILE=combined
    SBX_MOCA_HOST=<supervisor route host>      # a fourth distinct host; SBX_MOCA_TLS_{CERT,KEY} optional
    SBX_SANDBOX_IMAGE=<repo>@sha256:<digest>   # the in-cluster container sandbox (SBX_SANDBOX_REPLICAS, default 0)
    SBX_IMAGE=<repo>@sha256:<digest>           # pinned by digest too

- It turns the template store on, adds Moca Harness's keys to `moca-mu1`, and writes its files to
  `deploy/sbx/.generated-<namespace>/`, so the generated files of a plain Moca Sandbox namespace
  stay as they are.
- Egress credentials are not supported with it yet.
- On `combined`, any GitHub account can log in and use sessions. The sandbox routes and template
  writes still need enrollment: `SBX_ALLOWED_SUBJECTS`, an admin, or a subject enrolled through
  `/v1/subjects` ([Users, enrollment and roles](../../reference/users-and-roles.md)).

Clients log in once to the API host: `mocactl login --control-plane-url https://<api host>` for
sessions and `mocactl sbx login --control-plane-url https://<api host>` for sandboxes; later commands
use the login's control plane. When a Route's certificate is self-signed (`moca-ca.crt` for the
supervisor Route, in the generated folder) or the router's is not publicly trusted, set
`NODE_EXTRA_CA_CERTS=<ca.pem>` for `mocactl`.

### How other settings behave on the combined profile

- **`SBX_TEST_USERS`** is refused with `SBX_PROFILE=combined`: this installer keeps test users off
  there.
- **`SBX_RELEASE_CONTROL`**: the control plane also frees a deleted session's workspace and standby
  VMs on its worker at once, as it does for an ended sandbox.
- **`SBX_STORAGE_CLASS`** is also written into combined's `moca-credentials` claim.
- **`SBX_TEMPLATE_STORAGE_CLASS`** works with `SBX_PROFILE=combined` as with
  `SBX_TEMPLATE_STORE=1`, since combined turns the store on. Combined always has a second block
  claim beside the store (the credential PVC), so on a multi-zone cluster with an `Immediate` block
  class, both must attach to the control plane's node: put the store's claim on a
  `WaitForFirstConsumer` class with `SBX_TEMPLATE_STORAGE_CLASS`
  ([The store's claim on a multi-zone cluster](../sandbox-service/template-hosts.md)).
- **The template policy at deploy time** (`SBX_TEMPLATE_POLICY_FILE`) needs the template store,
  which combined turns on
  ([Writing the policy at deploy time](../sandbox-service/template-policy.md#writing-the-policy-at-deploy-time)).

### Operating a combined deployment

- **The release listener at a session's delete.** With the release listener on, the control plane
  also sends a release at a session's delete, to the worker the session last ran on. A session's
  release is audited as `session_workspace_release`, with the worker under `worker`, or
  `no_worker` when it never ran on one ([The release listener](../sandbox-service/runbook.md#the-release-listener)).
- **Treat `SH_INSTALLER_TOKEN` as admin-equivalent.** The combined control plane mounts and reads
  `SH_INSTALLER_TOKEN` from `moca-mu1`, so it has a working members-API bearer (the
  `/v1/subjects*` routes). It can grant the admin role. If the generated token may have been
  shared, rotate it: delete the key and re-run `setup.sh`. The mount needs the key present.
- **Rotating a `moca-mu1` key.** On the combined profile, `moca-mu1` also holds the exchange token
  and the credential KEK, and a rotation rolls the supervisor as well as the control plane.
- **Uninstalling.** The generated folder is `deploy/sbx/.generated-<namespace>/`, and
  `moca-supervisor-tls` is one more Secret to delete. The stored egress credentials' claim is
  `moca-credentials` (not `moca-sbx-credentials`), and `kubectl delete -k` deletes it, so back it up
  first if you may want it ([Uninstalling](../sandbox-service/runbook.md#12-uninstalling)).
- **Provenance records.** The template store's records include the kind `session`: a pinned Moca
  Harness session's create and delete
  ([Provenance records](../sandbox-service/template-policy.md#provenance-records-export-verify-and-redact)).
- **Upgrade notes.** The upgrade notes for both products are in
  [Upgrade notes](../day-2/upgrade-notes.md); the Moca Sandbox ones are in
  [Moca Sandbox upgrade notes](../sandbox-service/upgrade-notes.md).

## A KVM host shared with Moca Harness

**The egress proxy.** A host that also runs a Moca Harness microVM worker (`deploy/microvm`)
already has a `moca-egress.service`.

- If `/etc/systemd/system/moca-egress.service` exists and `/etc/sbx/manifest` has no `egress unit`
  line for it, `install-host.sh` logs
  `reusing the existing moca-egress.service (not installed by this script)`, wires the workers to
  its socket, and touches nothing else. Its allowlist is then that install's
  `/etc/serverless-harness/moca-egress.env`.
- **Ownership is by content.** The manifest records a digest of the unit it installed. If another
  install (`setup-microvm.sh`) later replaces `moca-egress.service`, a re-run logs
  `changed by another install; reusing it` and leaves it alone, and the last uninstall keeps it.
- **Egress records.** The host agent ships only this host's own sandboxes' events. An event with
  any other `sid`, such as a Moca Harness session's on the same proxy, stays in the journal and is
  only counted (`egressNotOurs`) ([Egress records](../sandbox-service/guest-egress.md#egress-records)).
- **Egress credentials.** `install-host.sh --egress` refuses a host whose `moca-egress.service` it
  did not install: the Moca Harness unit is configured by its own installer.

**The template host agent.**

- **`SBX_MEM_FLOOR_MIB`.** Set a fixed amount on a host shared with other work, such as Moca
  Harness sessions ([Template hosts](../sandbox-service/template-hosts.md)).
- **Pinned sessions hold workers.** A retired build's worker is stopped and removed only once no
  live sandbox runs on it and no pinned session's hold keeps it. Preemption never picks a worker
  that a pinned session's recent turn holds.
- **A `worker-defaults.env` change does not spare a pinned session.** The reinstall it triggers
  does not spare a worker a pinned Moca Harness session holds: idle between its turns, it is drained
  and restarted, and a session turn that lands in that moment fails once (once per
  `worker-defaults.env` change).

## Pin a session to a build

A Moca Harness session (`mocactl run`, not a `mocactl sbx` sandbox) can name a template too, on a
deployment that serves both sessions and templates (the `combined` route profile, say). Name it
when the session is created, in the same forms a sandbox takes (`ID`, `ID:TAG` or `ID@BUILD`):

```bash
mocactl sbx templates activate my-python --wait
mocactl run "fix the failing test" --option sandboxTemplate=my-python@sha256:<64 hex>
```

- The reference resolves to one registered build, kept for the session's life: the session shows
  `sandboxTemplate`, `sandboxBuildId` and `templateManifestHash`. `--option` is ignored when
  resuming a session.
- Its turns run only on workers of that build. With none attached, a turn is refused
  `503 sandbox_unavailable`, which a retry can clear. On an inactive build, the session create
  answers `409 template_not_active`, so activate it first, as above.
- The harness runs the build's seed once in the session's workspace, before the first tool call.
  After every turn, the result's `workspace` holds the whole diff from the seed; a diff over 4 MiB
  by default is left out (`patchRefused: too_large`), never cut
  ([Sandboxes and tiers](../../harness/concepts/sandboxes-and-tiers.md#templates)).
- An active session pinned to a build blocks its retire or reject (`409 build_in_use`): delete it
  when you are done (`mocactl sessions delete ID`).
- A pinned session keeps its build's worker charged to the template owner's memory allowance, as a
  live sandbox does.

### The template API on each route profile

- **Authentication.** On the `sandbox` route profile the caller must be enrolled
  (`403 not_enrolled`); on the `harness` profile any logged-in subject may call the read routes.
  _Client_ in the [Template API](../../sandbox/reference/templates-api.md) means any logged-in
  subject on the harness profile.
- **Every route profile.** The template, policy and quota routes are served on the `sandbox`,
  `harness` and `combined` profiles alike. Of the two create routes, the sandbox create is the
  `sandbox` profile's and the session create the `harness` profile's; `combined` serves both.

| Method | Path           | Who               | Template fields                                                   |
| ------ | -------------- | ----------------- | ----------------------------------------------------------------- |
| POST   | `/v1/sessions` | logged-in subject | `{sandbox: {template, activate?}}`, with the same reference forms |

The session create answers the same template errors as the sandbox create: `400 unknown_template`,
`409 template_not_active`, `410 template_retired`, and `503 maintenance` when it would take a lease
while an admin holds the deployment in maintenance.

## Clients and tools

- **`mocactl sbx` and Moca Harness's sandboxes.** Moca Harness, which runs whole agent sessions on
  its own workers, uses a different sandbox: `mocactl sbx` neither sees nor manages it.
- **Two logins.** The `mocactl sbx login` login is kept apart from the Moca Harness login of
  `mocactl login`: you can have both, and logging out of one leaves the other.
- **The installer's closing hint** about `SH_CONTROL_PLANE_URL` is for Moca Harness.
- **Recording a session's calls.** `mocactl run "prompt" --record issue.ndjson` records a Moca
  Harness session's calls, as `mocactl sbx … --record` does for sandbox commands. Under `run`, the
  prompt, the reply, the patch and other free text are kept only as their length
  ([Diagnose a user's issue](../sandbox-service/diagnose-issues.md)).
- **The relay's audit lines.** A `sandbox_exec` line carries `caller: "harness"` on Moca Harness's
  own Execs.
- **A harness exec token on the sandbox API.** `LeaseControl` and `Release` refuse a harness exec
  token with `PERMISSION_DENIED` (the harness never uses leases)
  ([Call the sandbox API from your own code](../../sandbox/reference/direct-api.md)).
