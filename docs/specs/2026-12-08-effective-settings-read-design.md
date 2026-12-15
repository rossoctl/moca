# Effective settings: an admin's read

- **Status:** implemented (control plane and mocactl): the admin read. The per-user read and the
  writes are follow-ups (§5).
- **Date:** 2026-12-08
- **Builds on:** [SBX0](2026-10-15-sbx0-internal-sandbox-service-design.md) §4 (the sandbox
  profile's settings), [template lifecycle](2026-11-03-template-lifecycle-and-provenance-design.md)
  §6.1 (the host agents' inventories) and §8 (the policy),
  [enrollment and roles](2026-11-08-enrollment-and-roles-api-design.md) (the admin role and the
  settings admin).

## 1. The problem

A sandbox-service deployment has no single place to read the settings it runs with. The values
`deploy/sbx/setup.sh` writes into the control plane's settings (the modes allowed, the idle and
cache-drop ceilings, the default and maximum lifetime, the caps, auto-install, release control,
egress credentials, the template hosts) can be read only with cluster access. The template policy
is readable through `GET /v1/policy`, but not beside the deployment settings it combines with. What
a host agent reports (whether it installs workers, its active limit) reaches the control plane but
is not shown, and a configured host that never reported is not shown at all. None of them says who
may change it, or how.

## 2. The read

`GET /v1/admin/settings` (`getAdminSettings`), on both profiles, with
`mocactl sbx admin settings [--json]`.

- **Who.** Any admin: a subject with the admin role, whether named in `SH_ADMIN_SUBJECTS` or
  granted it through the API. It is a read, so it needs no settings admin. Anyone else is
  `403 forbidden` (`403 not_enrolled` first on the sandbox profile, as on every route there).
- **What.** One entry per setting, in a fixed order:
  `{key, scope, value | set, source, writeRole, writer}`.
  - `scope: deployment`: the control plane's own settings as it loaded them at boot (its
    `CpConfig`): the sandbox profile's limits and lists, the template store and auto-install
    switches, the template hosts, release control and egress. `source` is `env:<NAME>` when that
    variable was set at boot, `default` when it was not. The control plane keeps the NAMES of the
    settings variables that were set (never their values) to tell the two apart.
  - `scope: policy`: the template policy's fields, `source: policy:<field>`. The answer's
    `policy` block carries the digest and record `GET /v1/policy` answers, so a read can be matched
    to the policy history. Without a template store (`SH_PROVENANCE_DIR`) `policy` is null and no
    policy entry is listed.
  - `scope: host`: per template host, what its agent last reported to the replica that answered
    (`source: host-report:<id>`): when (`reportedAt`), whether it installs workers itself
    (`agentInstall`), whether it takes part in preemption (`preempt`) and its active limit
    (`activeLimit`). Only limits, flags and times; never a
    path, a token file or a credential the host holds. A host in `SH_TEMPLATE_HOSTS` that never
    reported answers `reportedAt: null` with `source: no-report:<id>`, and nothing else. The values
    are as this replica last heard from each host; empty until each host's next inventory after a
    restart: the host registry is per replica and in memory, as for the `hosts` block of `GET /v1/templates`, so two
    replicas may answer differently, and `reportedAt` shows each value's age.
  - `writeRole` and `writer` name who may change it (operator, host operator, admin, settings
    admin) and how (a mocactl command, a route, or the deploy step: `deploy/sbx/setup.sh` re-run,
    `host-agent.env`).
- **The version** (`version`, API 1.59.0,
  [#1345](https://github.com/rossoctl/moca/issues/1345)). Beside `schema` and `policy`, the
  version of the control plane that answered: the value `GET /v1/discovery` advertises
  (`MOCA_VERSION`, baked in at image build), null where discovery answers null. `dev` means a
  build without a release version: an image built without `--build-arg MOCA_VERSION`, or a
  from-source run. A saved answer is read against the release that gave it, since setting names,
  defaults and the fields the read returns change between releases. Not a setting: no entry of
  `settings`. mocactl prints it on its first line (`control plane: 0.13.0`), with a note when it
  reads `dev`; an older control plane answers no `version`, and mocactl prints no line for it.
- **The runtime block** (`runtime`, API 1.58.0,
  [#1332](https://github.com/rossoctl/moca/issues/1332)). Beside `settings`, the replica that
  answered gives its V8 heap ceiling and heap use (`heap.heapSizeLimit`, `heap.usedHeapSize`,
  `heap.totalHeapSize`, bytes, from `v8.getHeapStatistics()`) and its own cgroup's memory limit and
  use (`cgroup.memoryMax`, `cgroup.memoryCurrent`, bytes, from cgroup v2's `memory.max` and
  `memory.current`, or cgroup v1's `memory.limit_in_bytes` and `memory.usage_in_bytes`), with
  `readAt`, the epoch second they were taken. `memoryCurrent` is the cgroup's whole charge, page
  cache and kernel memory included, not the process's RSS.
  - **The process's own cgroup.** The files are read in the cgroup `/proc/self/cgroup` names (v2's
    `0::<path>` line, or v1's memory controller line), below the cgroup mount that
    `/proc/self/mountinfo` shows, not at `/sys/fs/cgroup` itself: with the host's cgroup namespace
    the mount's top is the node's root cgroup. At the namespace's root (path `/`), cgroup v2 answers
    only where `memory.max` exists, which the kernel's cgroup v2 documentation gives non-root
    cgroups alone (a private namespace's root is the container's cgroup; the true root has none).
    On cgroup v1 the root has the files too, so path `/` answers null by choice: a rare private v1
    namespace gives up its figures so the node's root is never reported as the container's.
  - **Not a setting.** These are measurements, not rows of `SETTINGS`: the secret rule and
    `PUBLIC_SETTINGS` do not apply (nothing in them is secret), they enter no settings hash and no
    policy digest, and reading them changes nothing. They show what the process runs with whatever
    set it: the image's entrypoint, an operator's own `NODE_OPTIONS`, or the pod's limit.
  - **Per replica.** Each replica answers its own, so two replicas may answer differently.
  - **Never an error.** `memoryMax` is the string `max` for no limit; a cgroup file that cannot be
    read gives null, and the read still answers 200. An older control plane answers no `runtime`.
  - mocactl prints them after the settings, under their own heading, in MiB.
- **Settings the control plane does not hold** are not listed: a value read only by the relay or
  only by the workers (`SH_SANDBOX_MAX_INFLIGHT`, the workers' `SH_LEASE_*`, a worker's memory
  budget) would be a claim the control plane cannot check. The `writer` of a control-plane setting
  that the workers also clamp says so.

## 3. The secret rule

A token, a key or a CA is answered `set: true|false`, never its value, in the body, in `--json`
and in any log.

The rule is structural. Every setting is a row of one table (`settings.ts` `SETTINGS`); an entry
shows its `value` only when its key is on a separate allowlist (`PUBLIC_SETTINGS`). Every other
row answers `set`. A row added later for a secret is therefore hidden by default: forgetting the
allowlist hides a value, it never shows one.

The secrets the control plane holds outside its config (the session signing key
`SH_SESSION_TOKEN_PRIVATE_KEY`, the grant signing key `MOCA_GRANT_SIGNING_KEY`, the shared bearers
`SH_EXCHANGE_TOKEN` and `SH_INSTALLER_TOKEN`, `SH_TEST_USER_SECRET`, the OIDC client secret
`SH_OIDC_CLIENT_SECRET`, the credential KEK `SH_CREDENTIAL_KEK`, `SH_OPERATOR_INFERENCE_TOKEN`)
are answered from the names `settingsEnv` took at boot, and a Redis URL's user or password
(`redis.urlCredential`) from a boolean taken at boot: the read never receives their values at all.
The GitHub provider has no client secret (the device flow), and the relay's and workers' own tokens
are not the control plane's.

The tests plant a value for each secret the first cut holds (the janitor token, the exec CA, each
template host's and egress host's bearer, the relay's release token, every secret above, a Redis
password) and assert that none appears in the answer; that no allowlisted key is shaped like a
secret; and that a row left off the allowlist answers `set` only.

## 4. Out of scope

- **Writes.** The route is read-only. Settings change on today's routes (`PUT /v1/policy`,
  `PUT /v1/quota/{subject}`, the subject routes) and deploy steps, as each entry's `writer` says.
  Above all, nothing a host agent acts on is written through it.
- **`GET /v1/policy`** is unchanged.
- The settings that are not in this first cut (login and token lifetimes, inference, the harness
  profile's own settings, worker tuning): further rows of the same table.

## 5. Follow-ups

1. A per-user read, `GET /v1/me/settings` (`mocactl sbx settings`): what applies to the caller
   (quotas and allowance, the sandbox limits, the profiles, maintenance), without other subjects'
   data.
2. mocactl writes the template policy over the existing compare-and-set `PUT /v1/policy`.
3. Sandbox limits an admin may narrow at runtime, with the deploy-time value as the ceiling.
4. Host settings the control plane hands to its host agent, narrowing only.
5. One settings reference for the sandbox service in `docs/reference/configuration.md`.
