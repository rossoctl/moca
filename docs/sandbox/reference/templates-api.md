---
sidebar_position: 2
---

# Template API

> **Preview.** The template routes of the control plane are implemented but not yet declared
> Stable; interfaces and limits may change. Known limits: [Limits](../concepts/limits.md).

The REST routes a client calls to create, follow, activate, change and retire templates, with
their error codes, policy rule ids and quotas. The full contract, every field and every status, is
[`openapi.yaml`](../../api/openapi.yaml); this page is the map. What the states mean is in
[Templates, builds and activation](../concepts/templates.md), and the terminal path is
[Make your own templates](../how-to/templates.md).

## Conventions

- **Authentication.** Every route takes an API token as `Authorization: Bearer <token>` (the
  `sessionToken` scheme in the contract). On the `sandbox` route profile the caller must be
  enrolled (`403 not_enrolled`); on the `harness` profile any logged-in subject may call the read
  routes. Every route also answers `401` without a valid token. Neither is repeated below.
- **Every route profile.** The template, policy and quota routes are served on the `sandbox`,
  `harness` and `combined` profiles alike. Of the two create routes under "Use", the
  sandbox create is the `sandbox` profile's and the session create the `harness` profile's;
  `combined` serves both.
- **The template store.** The five `GET /v1/templates…` read routes work on any deployment:
  without a template store they list the templates the deployment declares
  (`SH_SANDBOX_TEMPLATES`). Every other route here, `GET /v1/policy` and `GET /v1/quota`
  included, needs the store (`SH_PROVENANCE_DIR`) and answers `400 invalid_request` without it.
- **Errors** are JSON, `{error, message?, …}`, with a stable `error` code (table below). A refusal
  that may clear by itself carries `Retry-After`. Another subject's `private` template answers
  `404 template_not_found`, as an unknown id does.
- **Who.** _Client_: an enrolled subject (any logged-in subject on the harness profile). _Owner_:
  the template's owner. _Admin_: a subject with the admin role, who may act on any template.

## Reads

| Method | Path                                | Who    | What it does                                                                                                                                                                         | `mocactl sbx`         |
| ------ | ----------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- |
| GET    | `/v1/templates`                     | client | the templates you can see, with their builds and readiness, and each host's limits and use                                                                                           | `templates`, `hosts`  |
| GET    | `/v1/templates/{id}`                | client | one template; each build with its spec, the seed included                                                                                                                            | `templates show ID`   |
| GET    | `/v1/templates/{id}/builds`         | client | its builds, newest first                                                                                                                                                             | `templates show ID`   |
| GET    | `/v1/templates/{id}/builds/{build}` | client | one build, by its build id (URL-encoded) or by the `b-<26 hex>` handle its create answered                                                                                           | `templates follow ID` |
| GET    | `/v1/templates/{id}/tags`           | client | its tags, each with its build and who set it when                                                                                                                                    |                       |
| GET    | `/v1/policy`                        | client | the policy (profiles, registries, trusted gate records, quotas), its `digest` and `record`                                                                                           | `policy`              |
| GET    | `/v1/quota`                         | client | your template quotas and use, where each comes from, and your live-sandbox cap                                                                                                       | `quota`               |
| GET    | `/v1/me/settings`                   | client | the settings that apply to you (quotas, sandbox limits, profiles), each with its source and who changes it                                                                           | `settings`            |
| GET    | `/v1/template-owners`               | admin  | each owner's templates with a registered default build (`id`, `kind`, `buildId`, `costMib`), the allowance that activates their personal ones (`neededMib`), and their allowance now | `templates owners`    |

The `hosts` list in `GET /v1/templates` is empty until a host agent reports, which never means
"no limit". Poll a build's `status` to follow it, and its `readiness` before a use.

Each template carries `owner`, `systemWide` and `kind`: `built-in` (no owner: the deployment
declared or imported it), `system` (owned, and promoted to system-wide by an admin) or `personal`
(owned, charged to its owner's memory allowance).

`GET /v1/template-owners` answers
`{owners: [{owner, templates: [{id, kind, buildId, costMib}], neededMib, allowance}]}`, one entry per
owner, sorted by subject. It lists only templates with a registered default build (one with none
has nothing to activate), and no declared template. `neededMib` is what an allowance must cover so
that writing it never leaves the owner over it: the `costMib` of the union of each `personal`
template's registered default build and every build of the owner's personal templates charged now
(leased, running or busy, a superseded one included), each worker counted once; `allowance` is `{limitMib, source}`, or `null` where no allowance rule applies. It sits outside
`/v1/templates/`, so `owners` stays a valid template id.

## Create and builds

| Method | Path                                       | Who                            | What it does                                                                          | `mocactl sbx`                   |
| ------ | ------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------- | ------------------------------- |
| POST   | `/v1/templates`                            | client                         | create a template, or a new build of your own; `202` queued                           | `templates create --spec F`     |
| POST   | `/v1/templates/{id}/builds`                | owner (an admin: any template) | a new build of an existing template; otherwise as the create, the body's `id` ignored | `templates build ID --spec F`   |
| POST   | `/v1/templates/{id}/builds/{build}/cancel` | owner, admin                   | withdraw a `queued`, `building` or `probing` build: it becomes `failed`               | `templates cancel ID --build B` |

- **The body** is `{id, image, spec, profile?, gateRecord?, visibility?}`. `image` is
  `[host[:port]/]path@sha256:<64 hex>` (lowercase path, no tag beside the digest). `spec` is a
  `moca-sbx-template-spec/1` document; its guest size is `guest_ram_mb` or its alias `guest_mb`,
  never both, and an `id` or `image` inside it must equal the create's. `gateRecord` is the gate
  record file, byte for byte. The whole body is at most 1 MiB. `visibility` defaults to
  `deployment`, except on a self-attested create (a profile with `selfAttest` and a gate record
  the policy does not trust): that one is stored `private`, and an explicit `deployment` is refused
  `409 self_attested`.
- **The answer** is `202 {templateId, buildId: null, build, status: queued}`; follow `build`, the
  handle. A policy refusal is `422 policy_refused` with `rule`, and nothing is queued.
- **Reuse.** The same image, spec, profile and gate record as a build of your own template that
  is registered or on its way answers that build with `reused: true` (`200` when registered,
  `202` before), and queues nothing. A failed or rejected build is never reused. With host
  agents, a registered build is not reused when fresh hosts report and none of them holds its
  snapshot: the create then queues a rebuild, which supersedes the old build when it registers.
- **Not enabled.** When the template's owner (you, for a new id) has a memory allowance of 0, the
  create is refused `403 templates_not_enabled` before any other check. It judges the owner, so an
  admin adding a build to your template is refused when your allowance is 0
  ([Quotas](#quotas)). A new build of a system-wide template is never refused so.
- **A full queue.** On `429 quota_exceeded` with `quota: buildsQueued`, wait for a build to finish
  and send the same create again; `mocactl sbx templates create` does that by itself, up to its
  `--timeout`.

## Lifecycle changes

| Method | Path                                       | Who          | What it does                                                                                     | `mocactl sbx`                       |
| ------ | ------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------ | ----------------------------------- |
| POST   | `/v1/templates/{id}/tags`                  | owner, admin | move 1 to 16 tags onto a registered build (`{tags, build}`)                                      | `templates tag ID TAG... --build B` |
| DELETE | `/v1/templates/{id}/tags/{tag}`            | owner, admin | remove a tag; its build stays. `default` is moved, never removed (`400`)                         | `templates untag ID TAG`            |
| PATCH  | `/v1/templates/{id}`                       | owner, admin | change `visibility` (`private` or `deployment`) or `description` (at most 1024 characters)       | `templates edit ID`                 |
| PUT    | `/v1/templates/{id}/owner`                 | admin        | hand the template to another enrolled subject (`{owner}`: `github:<id>` or `oidc:<sub>`)         | `templates transfer ID SUBJECT`     |
| POST   | `/v1/templates/{id}/promote`               | admin        | make the template system-wide: its builds, later ones included, are charged to nobody (no body)  | `templates promote ID`              |
| POST   | `/v1/templates/{id}/demote`                | admin        | make a system-wide template personal again (no body)                                             | `templates promote ID --demote`     |
| POST   | `/v1/templates/{id}/retire`                | owner, admin | retire every build (`{reason?}`, at most 1024 characters)                                        | `templates retire ID`               |
| DELETE | `/v1/templates/{id}/builds/{build}`        | owner, admin | retire one build; the others stay; a `default` on it moves to the newest registered one          | `templates retire ID --build B`     |
| POST   | `/v1/templates/{id}/builds/{build}/reject` | admin        | reject a registered build after the fact (`{reason}`, 1 to 1024 characters); it cannot be undone | none: call the route                |

- Each change writes a provenance record naming who made it and the value before. A change that
  changes nothing (a tag already on the build, a transfer to the current owner) answers
  `record: null`.
- A retire or a reject is refused `409 build_in_use` while a live sandbox runs on the build or an
  active session is pinned to it. Both are idempotent, and neither can be undone: a new build is
  the way back. A retired build's leases go, and the hosts holding it are told to stop its worker
  and then remove it.
- `deployment` visibility, and a transfer, are refused `409 self_attested` for a template with a
  self-attested build until an admin trusts its gate record.
- **Promote and demote** answer `{templateId, systemWide, subject, record}`. Each writes a
  `promote` record, `{from, to}`, naming the admin; an unchanged state answers `record: null`. A
  promotion is refused `409 not_shareable` unless the template is `deployment`-visible in effect
  and no build of it, registered or on its way there, is self-attested now; a built-in template
  is `400 invalid_request`. While promoted, the owner keeps every owner action, a new build of
  it is never refused `403 templates_not_enabled`, and `visibility: private` is refused
  `409 system_wide` ("demote it first"). A demotion is never refused: running leases stay, and
  the builds are charged to the owner again from then on.

## Activation

| Method | Path                            | Who                                     | What it does                                                                                                        | `mocactl sbx`                     |
| ------ | ------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| POST   | `/v1/templates/{id}/activate`   | anyone who can see the template         | take or renew your lease on a registered build (`{tag?, build?, leaseSeconds?}`; `build` is its handle or build id) | `templates activate ID [--wait]`  |
| POST   | `/v1/templates/{id}/deactivate` | lease holder; owner or admin with `all` | release your leases (`{stopNow?, all?}`); the owner's or an admin's `{all: true}` releases every subject's          | `templates deactivate ID [--all]` |

- **The lease** is 60 to 86400 s (`leaseSeconds`). Without it, it is the largest
  `idleLimitSeconds` of the hosts that hold the build, clamped to that range, else 3600 s.
  Activate again to renew it, without limit; a renewal does not count against your `active`
  quota again, nor against the owner's memory allowance.
- **The answer** is `200 {templateId, buildId, leaseUntil, host}`; `host` is null while no host
  agent has reported.
- **A system-wide build waiting for room.** System-wide builds are placed before personal ones. A
  system-wide build that fits no holder now, but would fit once idle personal workers on one of
  its holders stop, keeps its lease: the answer adds `readiness: activating` and `queued: true`,
  with `host: null`, and the build reads `activating` and `queued` (no `queuePosition`) until
  the room shows ([When memory is short](../concepts/templates.md#when-memory-is-short)). It is
  refused `409 no_active_slot` only when it would fit nowhere even then. A personal lease never
  displaces anything.
- **Refusals keep no lease:** `409 template_unavailable` (no registered build under that
  reference, no reporting host holds it, or `reason: memfile_mismatch`), `409 no_active_slot` with
  `Retry-After` (`reason: memory` when memory, not slots, is short), `410 template_retired`, or
  `429 quota_exceeded` with `quota: active` or `quota: memory`. A template the deployment declares in
  `SH_SANDBOX_TEMPLATES` takes no lease (`400 invalid_request`).
- **A worker its host can't start** does not refuse the activation: the lease is taken, and the
  build reads `unavailable` with `readinessReason` `not_installed`, `start_failed` or
  `install_failed` from its host's last report (`install_failed` only where the host agent
  installs workers itself, with template auto-install). A use of that build is refused at once
  (below).
  `mocactl sbx templates activate --wait` stops on `not_installed`, `start_failed` and
  `memfile_mismatch` (exit 1) and keeps waiting on `install_failed`, which the host retries.
- **The memory allowance.** A build of a template with an owner is charged to the owner's memory
  allowance, whoever activates it. When the owner has one, an activation over it is refused
  `429 quota_exceeded` with `quota: memory` and the fields `owner`, `limitMib`, `usedMib`,
  `costMib` (what this build would add) and `heldBy` (`[{template, buildId, costMib}]`, the
  owner's charged builds). If you are not the owner, `heldBy` lists only the templates you can see,
  and the message says the owner's allowance is full. A build already charged is never refused
  ([Quotas](#quotas)).
- **`all: true`** releases every subject's leases. The template's owner may send it, to free their
  allowance, and so may an admin; anyone else is refused `403 forbidden`. The `deactivate`
  record names the caller.
- **`stopNow: true`** skips the host's idle grace once no lease is left.

## Use: sandboxes and sessions

| Method | Path            | Who                                | Template fields                                                     |
| ------ | --------------- | ---------------------------------- | ------------------------------------------------------------------- |
| POST   | `/v1/sandboxes` | enrolled subject (sandbox service) | `{template, activate?}`; `template` is `ID`, `ID:TAG` or `ID@BUILD` |
| POST   | `/v1/sessions`  | logged-in subject                  | `{sandbox: {template, activate?}}`, with the same reference forms   |

- On a build that is not active, the create takes your lease and answers
  `409 template_not_active` with `readiness` and `Retry-After`: retry the same create after the
  wait. `activate: false` is refused the same way without starting anything. `Retry-After` is
  30 s, or the build's place in its host's start line when the host reports its start limit and a
  measured start time.
- On a build whose worker its host can't start (`readinessReason` `not_installed`,
  `start_failed`, `install_failed` or `memfile_mismatch`), the create is refused at once with
  `409 template_unavailable` (`readiness: unavailable`, `reason`) and takes no lease, since no
  wait would clear it. `install_failed` adds `Retry-After`, the time to the host's next install
  attempt.
- **The token mint** (`POST /v1/sandboxes/{id}/token`, which every Exec needs) refuses an existing
  sandbox on such a build the same way, when the relay does not list its worker. A mint whose
  worker presence cannot be read answers as before.
- **A worker expected back** (stopped to make room, `readinessReason: preempted`; or after a host
  restart, or after its leases ended) makes the mint a wait, not a token: it takes your lease as a
  first use would (unless you hold one) and answers `409 template_not_active` with `readiness`,
  `reason` when there is one, and `Retry-After`. So does a worker still attached while it is asked
  to make room. A personal build that can't be placed answers `409 no_active_slot` with
  `Retry-After`, and a lease over the quota `429 quota_exceeded`. Right after a build, before a
  host's inventory lists it, the mint waits too. Retry after the wait: the workspace is kept.
  `mocactl` waits up to 10 minutes (a minute for an MCP tool call). A mint with
  `{"activity": false}` (one that runs no command: `sbx get`, `sbx env`, `sbx rm`'s last step)
  never waits and takes no lease: it mints as before.
- The rest of a sandbox create is unrelated to templates: its `name`, `labels`, lease `mode`,
  `idleTimeoutS` and `cacheDropS`, and its idle lifetime `idleLifetimeS` (at least 3600 s, at most the
  deployment's maximum; `mocactl sbx create --lifetime`). See
  [Call the sandbox API from your own code](../how-to/direct-api.md).

The host agents' routes (`/v1/hosts/{host}/…`) take each host's own bearer, never a user token;
operators find them in [the runbook](../../operate/sandbox-service/runbook.md#the-template-host-agent).

## Error codes

| HTTP | Code                    | When                                                                                                                                                                                                                                                                                                 | What to do                                                                                         |
| ---- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 400  | `invalid_request`       | a malformed body or field; a route that needs the template store on a deployment without one; a cancel of a build not `queued`, `building` or `probing`; removing `default`; a tag moved onto a build that is not registered                                                                         | fix the request; the message names the field                                                       |
| 400  | `unknown_template`      | a sandbox or session names an unknown id, tag or build, one you cannot see, or a build that is not registered (a rejected one included)                                                                                                                                                              | check `mocactl sbx templates list`                                                                 |
| 403  | `not_enrolled`          | the caller is not enrolled for sandboxes                                                                                                                                                                                                                                                             | ask your operator to enroll you                                                                    |
| 403  | `forbidden`             | not the template's owner or an admin, or an admin-only route (a promote, a demote, `GET /v1/template-owners`); a `deactivate` with `all: true` from neither; a widening policy write by an admin not named in the settings                                                                           |                                                                                                    |
| 403  | `templates_not_enabled` | a create or a new build of a template whose owner has a memory allowance of 0 (never a new build of a system-wide template): "making templates isn't enabled for you on this deployment; ask an admin"                                                                                               | ask an admin for a memory allowance                                                                |
| 403  | `mode_not_allowed`      | a sandbox create or mode change asks for a lease mode the deployment does not allow                                                                                                                                                                                                                  | use `per-exec`                                                                                     |
| 404  | `template_not_found`    | an unknown template or build, or another subject's `private` template                                                                                                                                                                                                                                | check the id                                                                                       |
| 409  | `template_exists`       | the id is another subject's                                                                                                                                                                                                                                                                          | pick another id                                                                                    |
| 409  | `not_shareable`         | a promotion of a template that is not `deployment`-visible, or that has a self-attested build                                                                                                                                                                                                        | make it `deployment`-visible (an admin trusts a self-attested build's gate record first)           |
| 409  | `system_wide`           | `visibility: private` for a system-wide template: "demote it first"                                                                                                                                                                                                                                  | ask an admin to demote it, then change the visibility                                              |
| 409  | `self_attested`         | `deployment` visibility or a transfer for a template with a self-attested build, or a self-attested build added to a deployment-visible template                                                                                                                                                     | keep it private until an admin trusts the record                                                   |
| 409  | `template_not_active`   | a use on a build that is not active; its activation has started unless `activate: false`; on a token mint, the sandbox's worker is not attached (for example `reason: preempted`)                                                                                                                    | retry the same call after `Retry-After`                                                            |
| 409  | `no_active_slot`        | every host holding the build is at its active limit with leased builds, or (`reason: memory`) has no memory for its worker, or (`reason: not_held`) its host has not listed the new build yet; also on a token mint for a personal build that can't be placed                                        | retry after `Retry-After`                                                                          |
| 409  | `template_unavailable`  | no registered build under that reference, no host holds it, or (`reason: memfile_mismatch`) every holder reports its memory file wrong; on a create or a token mint, also `reason` `not_installed`, `start_failed` or `install_failed` (with `Retry-After`): the build's host can't start its worker | tell your operator; a rebuild clears a mismatch; after `install_failed`, retry after `Retry-After` |
| 409  | `build_in_use`          | a retire or reject while a live sandbox runs on the build or an active session is pinned to it                                                                                                                                                                                                       | delete those sandboxes or sessions first                                                           |
| 409  | `quota_changed`         | a `PUT /v1/quota/{subject}` whose `?expect=` is no longer the quota                                                                                                                                                                                                                                  | read again, then write                                                                             |
| 409  | `policy_changed`        | a `PUT /v1/policy` whose `?expect=` is no longer the policy's digest; the body's `digest` is the current one                                                                                                                                                                                         | read again, redo the change, then write                                                            |
| 410  | `template_retired`      | a sandbox create, session create or activation through a retired build, tag or template                                                                                                                                                                                                              | choose a live build, or move the tag                                                               |
| 422  | `policy_refused`        | a create failed a policy rule; `rule` names it (below)                                                                                                                                                                                                                                               | fix what the rule names                                                                            |
| 429  | `quota_exceeded`        | a template quota (`quota` names it: `templates`, `buildsQueued`, `owned`, `active`, `memory`), or the live-sandbox cap (no `quota` field); with `quota: memory`, also `owner`, `limitMib`, `usedMib`, `costMib` and `heldBy`                                                                         | free one, or ask an admin; for `memory`, the owner releases a build in `heldBy`                    |
| 503  | `maintenance`           | a sandbox create, an activation (a renewal too), or a session create or sandbox-token mint that would take a lease, while an admin holds the deployment in maintenance (live sandboxes keep running)                                                                                                 | retry after `Retry-After`                                                                          |
| 503  | `no_build_host`         | a create or a new build on a deployment with no template host (`SH_TEMPLATE_HOSTS`): nothing could ever build it                                                                                                                                                                                     | ask your operator to add a template host                                                           |

The complete list of the control plane's codes is the `Error` schema in
[`openapi.yaml`](../../api/openapi.yaml).

## Policy rule ids

A `422 policy_refused` names the first rule the create failed in `rule`. `mocactl sbx templates
create --dry-run` runs the checks that need only the inputs; whether a gate record is trusted, the
registry is allowed and the quotas, only the server decides. The `X` rules a gated profile adds,
what the image gate checks, and what to change for each are in
[The image gate and its rules](image-gate.md); the normative text of the `M` and `X` rules is in
[the gating rules](../../../deploy/sbx/template-onboarding/governance/GATING-RULES.md).

| Rule                                                                        | Checks                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `profile`                                                                   | the profile named (or the policy's default) exists                                                                                                                                                           |
| `M1`                                                                        | the image is pinned by digest, `[host[:port]/]path@sha256:<64 hex>`                                                                                                                                          |
| `registry`                                                                  | the image's registry is in `allowedRegistries` (compared case-insensitively); the deployment's own registry, written with its host, is admitted when either it or `<default>` is allowed                     |
| `registry.repository`                                                       | the image's repository is in that registry's `allowedRepositories`, when the policy lists any; an own-registry image is held to the lists of both its registry's name and `<default>`, however it is written |
| `M7.id`                                                                     | the template id is well formed                                                                                                                                                                               |
| `M7.guest`, `M7.vcpus`, `M7.workspace`                                      | guest at least 128 MiB, under one key only; 1 to 32 vCPUs; workspace at least 256 MiB                                                                                                                        |
| `M7.home`, `M7.egress`, `M7.seed`, `M7.probe`, `M7.tools`, `M7.description` | `guest_home` under `/tmp`; `egress` a boolean; `seed` a string; a well-formed probe; distinct tools; a description                                                                                           |
| `M7.skip_git_identity_check`, `M7.guest_home_gitconfig`                     | booleans when present                                                                                                                                                                                        |
| `M7.spec_id`, `M7.spec_image`                                               | an `id` or `image` in the spec equals the create's                                                                                                                                                           |
| `M8`                                                                        | `guest_home_gitconfig` only with `guest_home`, and never with `skip_git_identity_check`                                                                                                                      |
| `M9`                                                                        | the probe's expected result was measured (`probe_status` not `unmeasured` or `none`)                                                                                                                         |
| `envelope`                                                                  | guest, vCPUs and workspace within the profile's envelope                                                                                                                                                     |
| `gate.json`                                                                 | the gate record is a JSON object                                                                                                                                                                             |
| `X1`, `X1.trusted`, `X1.image`                                              | the gate passed; its sha256 is trusted (or self-attested on a `selfAttest` profile); it is for this image                                                                                                    |
| `X1.offline`                                                                | the gate's test floor was checked offline, where the profile requires it                                                                                                                                     |
| `X1.self.scope`, `X1.self.egress`, `X12.self`                               | a self-attested record: claimed by one subject only; egress only where the profile allows; commits refused                                                                                                   |
| `X10`, `X10.record`                                                         | the spec's `source_record_digest` is the image's digest, and the gate record it names is sent                                                                                                                |
| `X11`                                                                       | `egress: false`, on a profile that requires it                                                                                                                                                               |
| `X12`                                                                       | `skip_git_identity_check` only with a gate record showing commits refused, under every profile                                                                                                               |
| `X14`                                                                       | `probe_status` is `vm` or `emulation`                                                                                                                                                                        |
| `X15`                                                                       | the exact guest size and vCPUs the profile sets (`envelope.exact`); a profile that requires X15 and sets none fails it                                                                                       |

What to change for each `X` rule, and what the image gate checks before a create, is in
[The image gate and its rules](image-gate.md#the-create-time-rules-for-a-gated-create).

A profile's `envelope.exact`, the size X15 checks, must fit within its maximums: `PUT /v1/policy`
refuses an `exact.guestMb` above `maxGuestMb` or an `exact.vcpus` above `maxVcpus`
(`400 invalid_request`, naming the profile and the field). On a policy stored before that check
with such a profile, a create on it that requires X15 fails `X15`, or `envelope` for a spec at the
exact size: no spec passes both.

A build refused later, at registration, is `rejected` with `reason.rule` naming a field of its
template record or snapshot manifest (`T.…`, `S.…`; `T.unique` when another build already has
that snapshot). On a deployment with worker tokens on (`SH_WORKER_TOKENS=1`), two more rules check
the template record's worker: `W.id`, it is named from the build's handle
(`sbx_<template id, - as _>_<the first 12 hex after the handle's "b-">`, what
`template-build.sh --build-tag` names it), and `W.declared`, it is not a declared template's
worker. With worker tokens off, neither runs. A failed build's reason leads with a code
([the runbook](../../operate/sandbox-service/runbook.md#the-template-host-agent) lists them).

## Quotas

| Quota          | Default | Counts                                                                                                | Checked on                                                                 | Refusal                                                                  |
| -------------- | ------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `templates`    | 100     | templates you own with a build registered or on its way there                                         | a create of a template that holds no such build                            | `429 quota_exceeded`, `quota: templates`                                 |
| `buildsQueued` | 10      | builds of your templates not yet built (`queued`, `building` or `probing`)                            | a create or new build that queues one                                      | `429 quota_exceeded`, `quota: buildsQueued`                              |
| `active`       | 8       | builds you hold a live activation lease on, on personal templates whose owner has no memory allowance | an activation, and a first use that takes a lease                          | `429 quota_exceeded`, `quota: active`                                    |
| `owned`        | 200     | template ids you own in any status, failed and retired ones included                                  | a create of a new id                                                       | `429 quota_exceeded`, `quota: owned`                                     |
| `memoryMib`    | not set | the memory, in MiB, your templates' charged builds hold, whoever uses them                            | an activation, and a first use that takes a lease; 0 also refuses a create | `429 quota_exceeded`, `quota: memory`; at 0, `403 templates_not_enabled` |

- The defaults are the default policy's; your deployment's may differ, and an admin may set
  yours apart (`mocactl sbx templates quota`). `mocactl sbx quota` (`GET /v1/quota`) shows the
  limits that apply to you, your use, and whether each comes from the default or your own
  override (`quotaSource`, `ownedSource`). `mocactl sbx settings` (`GET /v1/me/settings`) shows the same values beside
  the sandbox limits and the profiles, each with who may change it; it shows only yours.
- `memoryMib`, the **memory allowance**, is a whole number of MiB, 0 or more. A build of a
  template you own is charged at its guest RAM plus 128 MiB while anyone holds a live lease on it,
  or its worker runs or is busy on a host (in its idle grace, or with a live sandbox or a pinned
  session). A template the deployment declares, and a system-wide one (`kind: system`), is charged
  to nobody, and its activation checks no quota: neither `memoryMib` nor `active`. An override without `memoryMib` has the default's. With neither set it reads as 0
  (`source: unset`) once auto-install is on, and with it off no allowance applies at all.
- **One rule per lease.** While a template's owner has an allowance, it bounds the leases on that
  template's builds and `active` does not count them; otherwise your `active` applies as before.
- `GET /v1/quota` shows the allowance as `memory`: `{limitMib, usedMib, source, charged}`, where
  `source` is `subject`, `default` or `unset` and `charged` lists `{template, buildId, costMib}`;
  it is `null` when no allowance rule applies.
- `owned` is a lifetime cap: a template whose builds all failed or were retired stops counting
  against `templates`, but still counts against `owned`.
- The live-sandbox cap (3 per subject by default, and a total for the service) is not a template
  quota, but `GET /v1/quota` shows it as `sandboxes` on the sandbox service
  ([Limits](../concepts/limits.md)).

Setting quotas and the policy is an admin's job:
[Self-serve templates and the policy](../../operate/sandbox-service/runbook.md#5-adding-updating-and-removing-a-template)
in the runbook.
