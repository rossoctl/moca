---
sidebar_position: 5
---

# Context Service and workloads

> **Preview.** Workloads are implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Runs](#runs).

A **workload** is your private environment for delegated tasks: the context they work from and,
optionally, sandboxes of its own. Use one to give a subagent a directory of files without sending
them with every task. Only the user who creates a workload can use it. Operators: turning workloads
on is in [For operators](#for-operators).

The files live in a Context stored by [Context Service](https://github.com/rossoctl/context-service).
Moca keeps the workload record. `mocactl` talks to Moca for the workload's lifecycle and sends the
context bytes straight to Context Service:

![Moca workloads with Context Service](context-service-workloads.svg)

1. **Create:** `POST /workloads` creates the workload and its Context, and returns a one-time upload
   grant.
2. **Upload:** the client sends the bundle straight to Context Service with that grant. Moca never
   handles the bytes.
3. **Activate:** `POST /workloads/{id}/activate` names the uploaded revision; Context Service freezes
   it.
4. **Run:** a synchronous `POST /runs` with a `workloadId` runs a prompt with the frozen revision
   available read-only, or as a writable copy for that run.
5. **Delete:** `DELETE /workloads/{id}` deletes the Context, then the workload. `GET /workloads`
   lists your live workloads at any point, so you can find one without its id.

## Use a workload with mocactl

You need `mocactl` logged in to a deployment with workloads on, and
[`contextctl`](https://github.com/rossoctl/context-service#install) to build the context file.

```bash
contextctl ctx pack ./repo -o ctx.context           # the directory's files, under workspace/
id=$(mocactl workloads create --context ctx.context --name demo)   # steps 1 to 3
sid=$(mocactl spawn "summarize the repo" --kind prompt --workload "$id")   # step 4
mocactl get "$sid"                                  # once `mocactl subagents` says done
mocactl workloads list                              # what you own
mocactl workloads delete "$id"                      # step 5
```

`ctx pack` needs a Context Service with workspace bundles, on the server as well as the client. Each
flag is described in [Delegate with context](use-mocactl.md#delegate-with-context). With workloads
off, every `/workloads` route answers `501 workloads_unavailable`.

## Routes

Every route takes your control-plane API token (`Authorization: Bearer`, scope `api`), even when
`SH_REQUIRE_AUTH` is off. A missing token is `401 token_required`; a session token or a bad token is
`401 token_invalid`.

| Route                                            | Success                                                                                                            | Errors                                                                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /workloads`                                | `201` workload plus `upload` grant                                                                                 | `400`, `409 workload_name_taken`, `429 workload_quota_exceeded`                                                                                                                          |
| `POST /workloads/{name}/uploads`                 | `201` a fresh grant                                                                                                | `404`, `409 workload_not_awaiting_upload`                                                                                                                                                |
| `POST /workloads/{name}/activate` `{"revision"}` | `200` workload, status `ready`; for a workload with sandboxes, `202` status `provisioning` until all have attached | `400 revision_invalid`, `404`, `409 workload_already_active`, `409 workload_not_activatable`, `409 workload_state_changed`, `409 workload_object_conflict`, and Context Service's `409`s |
| `GET /workloads`                                 | `200` the caller's own workloads                                                                                   | —                                                                                                                                                                                        |
| `GET /workloads/{name}`                          | `200` workload                                                                                                     | `404`                                                                                                                                                                                    |
| `DELETE /workloads/{name}`                       | `204` (`202`, status `deleting`, while a workload's own sandboxes are still terminating: repeat the `DELETE`)      | `404 workload_already_deleted`, `404`, `409`                                                                                                                                             |

- **Create.** `POST /workloads` takes `name` (a lowercase Kubernetes name of at most 50 characters;
  generated if omitted), `contextType` (`workspace`, the default, `state`, `memory`, `knowledge` or
  `artifacts`) and `workspace` (`size` in `Mi` or `Gi`, default `1Gi`, and an optional
  `storageClass`). Other fields are refused. The client PUTs its bundle to `upload.uploadUrl` with
  `upload.token`. The grant expires after five minutes; `POST .../uploads` issues another while the
  workload awaits upload.
- **Activate.** Name the revision the upload returned. The workload becomes `ready`. Context
  Service's `409` codes pass through, for example `revision_mismatch` when that revision is not the
  one uploaded. Repeating an activation with the same revision is a no-op; another revision answers
  `409 workload_already_active`, and a workload neither awaiting upload nor active answers
  `409 workload_not_activatable`.
- **List.** `GET /workloads` lists your live workloads, newest first, as
  `{"workloads": [...], "nextCursor"?: number}`, each with `createdAt`. `?limit` (50 by default, 200
  at most) and `?cursor` page it; an unusable value falls back rather than erroring. A `deleting`
  workload is listed, because it still holds a quota unit; a `deleted` one is not. The listing never
  settles a `provisioning` workload, so its `sandboxes.ready` can lag: `GET /workloads/{name}`
  settles one.
- **Delete.** `DELETE` deletes the Context, then marks the workload `deleted` and frees its name and
  quota. If Context Service fails, the workload stays `deleting` and a repeated `DELETE` retries.
  Deleting an already-`deleted` workload answers `404 workload_already_deleted`, so a repeated delete
  is distinguishable from a wrong name (`404 workload_not_found`); `mocactl workloads delete` treats
  it as success. `GET` still reports a deleted workload for `MOCA_WORKLOAD_DELETED_TTL_SECONDS` (a
  day by default); after that the name is unknown again and reusable.

A workload moves `creating` → `awaiting_upload` → `ready`, or, with
[own sandboxes](#own-sandboxes), `awaiting_upload` → `provisioning` → `ready`. A `DELETE` moves it
to `deleting`, then `deleted`; a create that fails ends `deleted`, or `deleting` when its Context
could not be deleted (repeat the `DELETE`). A deleted workload never becomes active again. A
re-created name is a new workload with a new Context, so a request from before the delete cannot act
on it. A request that loses a race with another lifecycle request answers
`409 workload_state_changed` and changes nothing. Context Service failures answer
`502 context_service_error`.

## Runs

A run on a workload is a synchronous prompt run (`"kind": "prompt"`) with a `workloadId`, made with a
session token. Its errors:

| Answer                             | When                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `404 workload_not_found`           | The workload is missing, or another user's                                                                                               |
| `409 workload_not_ready`           | The workload is not `ready`                                                                                                              |
| `400 workload_run_requires_prompt` | The run is not a prompt run                                                                                                              |
| `401 token_required`               | No token. With `SH_REQUIRE_AUTH=true` this comes before the checks below                                                                 |
| `501 workload_runs_unavailable`    | An async turn (`POST /v1/sessions/{id}/turns`) naming a `workloadId`, refused at submission, or any workload run while workloads are off |
| `400 async_removed`                | A `/runs` request with `"async": true`, whatever it names                                                                                |

The sandbox tier is the session's, chosen as for any other run.

**Where the agent starts.** The run gets its own view of the context at
`/workspace/.moca-context/runs/<session>`, and that is its working directory. When the revision holds
only a top-level `workspace/` directory (what `contextctl ctx pack` makes), the view shows that
directory, so `src/` sits at the root. Otherwise the view shows the whole revision. The prompt tells
the agent its working directory and, for a read-only run, that the session's own working directory
(`/workspace/<session>` on container workers) is writable scratch space.

**Writable copies.** `"contextWritable": true` gives the run its own writable copy instead of a
read-only view, for tasks that edit files, rerun tests or build. The copy is discarded when the run
ends, so ask the agent to return its changes (a diff, test output) in its answer. Exec bits survive,
so a bundled `./test.sh` runs as is. `contextWritable` must be a boolean
(`400 context_writable_invalid`), and `true` needs a `workloadId`
(`400 context_writable_requires_workload`); `false` is ignored.

**Limits on shared sandboxes:**

- Read-only is enforced by file permissions only: the agent runs as the same user as the files and
  could change them. Each user's cached copy is its own and its name cannot be guessed, but an agent
  can still alter, and learn the name of, any copy present on its sandbox.
- Shared sandboxes are not a boundary between users: tasks from different users can run on the same
  sandbox, as the same Linux user, one after another. For sandboxes only your runs use, see
  [Own sandboxes](#own-sandboxes).
- After the run, its view or copy is removed and, by default, so is any revision no run still uses.
- Only Moca's own long-running sandbox workers, reached through the relay, are supported: a run whose
  sandbox is reached another way fails without running a turn.

## Own sandboxes

A workload can get sandboxes of its own instead of the shared pool. Your operator has to turn this on;
without it, `sandboxes` is refused as an unknown field (`400 workload_field_not_allowed`).

`POST /workloads` takes `"sandboxes": {"count": 1, "tier": "container"}` (in `mocactl`,
`--sandboxes N`). `count` is 1 to `MOCA_WORKLOAD_MAX_SANDBOXES` (default 2;
`400 sandboxes_count_invalid` otherwise). `tier` is `container`, the default; `microvm` answers
`400 sandbox_tier_unavailable`.

1. **Activate** freezes the revision, then the workload is `provisioning` while its sandboxes start
   (`202`, `status: provisioning`).
2. **`GET`** (or a repeat activate) moves it to `ready` once all `count` sandboxes are attached, and
   shows `sandboxes: {count, tier, ready}`. Until then runs answer `409 workload_not_ready`.
3. **Runs** execute only on the workload's own sandboxes. When none is attached (a pod restarting),
   a run answers `503 workload_sandbox_unavailable` with `Retry-After`; it never falls back to the
   shared pool.
4. **Delete** removes the sandboxes and their storage first, then the Context and the record. If pods
   are still stopping after `MOCA_PROVISIONER_DELETE_WAIT_MS` (60 s by default), it answers `202` with
   `status: deleting`; repeat the `DELETE` to finish.

If provisioning fails, the workload stays `provisioning` with an `error` field: repeat the activate
with the same revision, or, when a repeat cannot fix it, `DELETE` and re-create. The common answers
are `429 owner_sandbox_quota_exceeded` (you would exceed `MOCA_OWNER_MAX_SANDBOXES`, default 4: delete
another workload), `503 seed_budget_full` (repeat after `Retry-After`) and `400 workspace_size_too_small`
(re-create with a larger `size`). The full list is in [For operators](#provisioner-refusals).

### A mounted context (`workspace.mount`)

A workload with `sandboxes` can also get a volume of its own, mounted into its sandboxes, instead of
a copy per run: `"workspace": {"mount": "read-only"}` or `"writable"` (in `mocactl`,
`--mount read-only|writable`), with an optional `size` (default `1Gi`, at most
`MOCA_WORKLOAD_MAX_STORAGE`, default `10Gi`) and `storageClass` (one of
`MOCA_WORKLOAD_STORAGE_CLASSES`). `mount` without `sandboxes` is
`400 workspace_mount_requires_sandboxes`.

- The context is mounted at `/workspace/context`: `read-only` at the frozen revision, `writable` at
  the workload's own tree, which later runs (on any of its sandboxes) see as the last one left it. A
  run starts there, at `workspace/` when that is the revision's only content.
- `contextWritable: true` on a `read-only` mount gives that run its own copy; on a `writable` one it
  changes nothing. Concurrent runs of a `writable` workload share the tree with no locking.
- `size` must hold the compressed bundle plus the revision once (`read-only`) or twice plus what runs
  write (`writable`), and 10% and 16 MiB more for the filesystem; activate refuses a smaller one
  with `400 workspace_size_too_small`.
- If `GET` shows `error: seed_bundle_missing`, repeat the activate with the same revision.
- Nothing turns the writable tree back into a revision or exports it; it goes with the workload at
  `DELETE`.

## Names are per user

Each user has their own names: two users can each own `demo`. Another user's workload is
indistinguishable from a missing one (`404 workload_not_found`, never `409`). `GET /workloads` reads
only the caller's own index, so it cannot show, or even count, another user's workloads. No route
lists anyone else's, and there is no administrative listing.

The Context's name in Context Service is derived from the owner, the workload name and its creation,
so it is unique per user and per re-creation and does not reveal the owner. Moca never returns it.
Context Service records the user (`user:<subject>`) as the Context's owner.

## For operators

The rest of this page is for the operator who turns workloads on and runs them.

### Settings

| Variable                                 | Meaning                                                                                                                                                                                                                                                                                              |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MOCA_CONTEXT_WORKLOADS_ENABLED`         | `1` turns the routes on, together with `CONTEXT_SERVICE_URL`                                                                                                                                                                                                                                         |
| `CONTEXT_SERVICE_URL`                    | Internal base URL of Context Service                                                                                                                                                                                                                                                                 |
| `CONTEXT_SERVICE_TOKEN`                  | Bearer Context Service accepts for its trusted routes                                                                                                                                                                                                                                                |
| `CONTEXT_SERVICE_PUBLIC_URL`             | Base URL clients upload to; HTTPS, or HTTP on loopback only                                                                                                                                                                                                                                          |
| `CONTEXT_SERVICE_NAMESPACE`              | Context namespace; defaults to `POD_NAMESPACE`, then `default`                                                                                                                                                                                                                                       |
| `CONTEXT_SERVICE_TIMEOUT_MS`             | Per-request timeout, default `5000`                                                                                                                                                                                                                                                                  |
| `MOCA_CONTEXT_MAX_WORKLOADS_PER_OWNER`   | Live workloads per user, default `5`                                                                                                                                                                                                                                                                 |
| `MOCA_CONTEXT_MAX_STORAGE_GIB`           | Largest `workspace.size`, default `10`                                                                                                                                                                                                                                                               |
| `MOCA_CONTEXT_STORAGE_CLASSES`           | Comma-separated StorageClasses a caller may name; empty allows none                                                                                                                                                                                                                                  |
| `MOCA_WORKLOAD_DELETED_TTL_SECONDS`      | How long `GET` still reports a deleted workload, default `86400`                                                                                                                                                                                                                                     |
| `MOCA_CONTEXT_ROLLBACK_RETRY_ATTEMPTS`   | Attempts at the create-rollback's Context Service cleanup, including the first, while Context Service is unreachable, default `3`; `1` means no retry. Against a black-holed Context Service, a failed create answers in about `attempts × CONTEXT_SERVICE_TIMEOUT_MS + (attempts - 1) × backoff` ms |
| `MOCA_CONTEXT_ROLLBACK_RETRY_BACKOFF_MS` | Backoff between those attempts, default `500`                                                                                                                                                                                                                                                        |
| `MOCA_CONTEXT_BUNDLE_MAX_BYTES`          | Largest bundle a run downloads, default `268435456` (256 MiB)                                                                                                                                                                                                                                        |
| `MOCA_CONTEXT_BUNDLE_MAX_EXPANDED_BYTES` | Most a bundle may inflate to, default `1342177280` (1.25 GiB)                                                                                                                                                                                                                                        |
| `MOCA_CONTEXT_BUNDLE_MAX_ENTRIES`        | Most entries a bundle may hold, default `10000`                                                                                                                                                                                                                                                      |
| `MOCA_CONTEXT_BUNDLE_CACHE_BYTES`        | Moca's in-memory bundle cache, default `67108864` (64 MiB)                                                                                                                                                                                                                                           |
| `MOCA_CONTEXT_DOWNLOAD_BUDGET_BYTES`     | Bytes all downloads in flight may buffer, default `536870912` (512 MiB)                                                                                                                                                                                                                              |
| `MOCA_CONTEXT_EXPORT_TIMEOUT_MS`         | Timeout for one bundle download, default `300000`                                                                                                                                                                                                                                                    |
| `MOCA_CONTEXT_CACHE_SECRET`              | Secret for the sandbox cache names; random per process if unset                                                                                                                                                                                                                                      |
| `MOCA_CONTEXT_SANDBOX_RETAIN_MINUTES`    | Minutes an unused revision stays on a sandbox, default `0`                                                                                                                                                                                                                                           |

A missing token or an unsafe public URL answers `500 workloads_misconfigured`. The entry limit
matches Context Service's upload limit. The expanded limit is a quarter above Context Service's
1 GiB, because it also counts tar headers and padding. The download budget must be at least
`MOCA_CONTEXT_BUNDLE_MAX_BYTES`: a download that could never fit is refused at once. A writable run
keeps the cached revision and its own copy, so it takes up to twice the expanded limit on the
sandbox's disk while it runs, plus what the agent writes.

`MOCA_CONTEXT_SANDBOX_RETAIN_MINUTES` keeps unused revisions on a shared sandbox longer, which saves
a transfer for repeated runs at the cost of leaving that user's context on the sandbox for the
next user's task. A writable copy left by a harness that died is swept a day later.

On Kubernetes, `deploy/k8s` reads these from an optional `moca-context-service` ConfigMap (keys
`enabled`, `url`, `public-url`, `namespace`) and Secret (key `token`), and allows the supervisor to
reach pods labelled `app.kubernetes.io/name: context-service` on port 8080 in the `context-service`
namespace:

```bash
kubectl -n moca create configmap moca-context-service \
  --from-literal=enabled=1 \
  --from-literal=url=http://context-service.context-service.svc:8080 \
  --from-literal=public-url=https://context.example.com
kubectl -n moca create secret generic moca-context-service --from-literal=token="$CS_TOKEN"
kubectl -n moca rollout restart deployment/moca-supervisor
```

### How a run gets its context

Delivery is lazy. Moca downloads the frozen bundle from Context Service's trusted export
(`GET /internal/v1/namespaces/{ns}/contexts/{name}/revisions/{sha256}/bundle`) only when the selected
sandbox lacks that revision, once per revision: concurrent runs share one download, and a bounded
in-memory cache, keyed by user, Context and revision, serves later ones. Deleting a workload drops its
cached bundles. Each download reserves its `Content-Length` (or the size ceiling when the length is
unknown) from the download budget before buffering, and waits up to the export timeout for budget to
come free. A bundle over the size ceiling, one that inflates past the expanded ceiling, or one with an
incomplete gzip stream is refused and never cached.

The harness copies the raw bytes over SandboxExec in 8 MiB chunks, checks their sha256 in the
sandbox, refuses an archive with more entries than the entry limit, extracts it read-only (write
permission removed; directories stay traversable and executable files keep their exec bit) and
publishes the revision atomically under `flock`. A writable copy is made from that cached revision
with `cp -a` into a staging directory, then renamed into place, so the run's path is never a partial
directory. Each user's copy is cached separately, under a name derived with an HMAC under
`MOCA_CONTEXT_CACHE_SECRET`, which the agents never see.

The sha256 check proves transport integrity only: the extracted bytes are the ones Moca downloaded.
A Context Service revision is a digest of the Context's files, not of the compressed bundle, so Moca
trusts Context Service's authenticated export for the revision's identity.

### Turning on own sandboxes

Own sandboxes need `moca-provisioner` and `MOCA_PROVISIONER_URL` on the workers. On Kubernetes:
`SH_WORKLOAD_SANDBOXES=1 deploy/k8s/setup.sh ...`.

- **What it creates.** At activation the provisioner creates a StatefulSet, a headless Service and a
  Secret holding a signed attach token, all named after the workload's derived Context name, in
  `moca-sandbox`; for a mounted context, a PVC `<wl>` too, before the StatefulSet. The pods attach to
  the relay with that token, and the relay labels their records with the workload and its owner from
  the token alone. The worker presents `MOCA_PROVISIONER_TOKEN` and forwards the caller's API token,
  which the provisioner verifies itself, so a worker can provision only for users whose tokens it
  holds. The attach token lasts `MOCA_ATTACH_TOKEN_TTL_S` (a day by default) and is re-minted once
  half of that is left; the sandbox reconnects with the new one when no command is running.
- **The volume.** The PVC is `ReadWriteOnce`, and then every sandbox of the workload is scheduled
  onto one node (required pod affinity); a class marked `rwx` gives `ReadWriteMany` and no affinity.
  `ReadWriteOncePod` is not used.
- **The seed.** At activation the worker downloads the frozen bundle and hands it to the provisioner
  (`PUT /internal/v1/workloads/{name}/{generation}/bundle`). The provisioner holds it in memory within
  `MOCA_PROVISIONER_SEED_BUDGET_BYTES` (1 GiB by default, across every workload waiting to seed, at
  most half of it per owner) for at most `MOCA_PROVISIONER_SEED_HOLD_S` (10 minutes by default). Pod
  `<wl>-0`'s init containers fetch it from the provisioner's seed port (8081, `GET /seed/v1/bundle`,
  authenticated with the workload's attach token) and extract it into `revision/<revision>/`,
  read-only; for `writable`, a second one copies that into `moca-workspace/`. The other pods wait for
  pod 0 and never write. Once pod 0 has seeded, the provisioner removes the `moca.dev/seed-revision`
  annotation and drops the bundle, so a pod that restarts later never seeds again. A provisioner
  restart before the seed loses the bundle (`error: seed_bundle_missing`); a repeat activate resends
  it.
- **The pod template.** The PodTemplate `moca-workload-sandbox` in `moca-sandbox`
  (`deploy/k8s/base/workload-sandboxes/template.yaml`) is what every workload sandbox starts from:
  the shared pool's image, resources, relay address and hardening, without its relay token. Patch it
  in an overlay like any other manifest. It is read when a workload's StatefulSet is created, so a
  change reaches workloads created after it.
- **What the provisioner may do.** Its Role covers StatefulSets, Services, Secrets and PVCs in
  `moca-sandbox`, but it never reads a Secret: it writes each workload's token blind and keeps the
  token's expiry on the StatefulSet (`moca.dev/attach-exp`). A ValidatingAdmissionPolicy (Kubernetes
  1.30 or newer) limits what it writes to workload names (`w-<32 hex>`, `w-<32 hex>-attach`), to a
  headless, port-less Service selecting only the workload's own pods, and to a pod whose volumes are
  only `emptyDir`, `configMap`, `downwardAPI`, its own token Secret and its own PVC, that runs as
  `moca-workload-sandbox` with no service-account token, and uses no host namespace or privileged
  container. A PVC it creates must be named `w-<32 hex>` and use an allowlisted StorageClass
  (`SH_WORKLOAD_STORAGE_CLASSES` on Kubernetes, which `setup.sh` also gives the provisioner and the
  workers, and whose other classes the `moca-sandbox` ResourceQuota holds at zero storage). Its
  egress is the Kubernetes API server's addresses, which `setup.sh` reads from the `kubernetes`
  Service, and Redis (with DNS) for the orphan sweep.
- **Run exactly one replica.** The per-owner cap, and the order of one owner's activations, deletes
  and token re-mints, are serialized inside the process. A second replica makes the cap advisory. A
  request that only keeps or lowers a workload's `count` is never refused by the cap.
- **Turning it off.** `SH_WORKLOAD_SANDBOXES=` removes the provisioner and its objects, and is
  refused while any workload's sandboxes exist: delete those workloads first, or pass
  `--delete-workload-sandboxes` to delete their StatefulSets, Services, Secrets and PVCs with it. It
  stops the provisioner before it checks, so no activate can add sandboxes in between. The workload
  records stay: their runs answer `503 workload_sandbox_unavailable`, and deleting them needs the
  feature on again, so prefer deleting the workloads first.

### Provisioner refusals

A failed provisioning leaves the record in `provisioning` with an `error` field, since a frozen
revision cannot be unfrozen; a repeat activate with the same revision retries. The `error` goes once
the record is `ready`. The provisioner's refusals pass through on activate:

| Answer                                          | Meaning                                                                                                                                                                                                                                                                      | Way out                                                     |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `429 owner_sandbox_quota_exceeded`              | The owner's sandboxes across all workloads would exceed `MOCA_OWNER_MAX_SANDBOXES` (default 4). Has `Retry-After`.                                                                                                                                                           | Delete another workload, then repeat the activate           |
| `400 sandboxes_count_exceeded`                  | `count` is above the provisioner's `MOCA_WORKLOAD_MAX_SANDBOXES`, which is lower than the workers'. An operator mismatch.                                                                                                                                                    | `DELETE`, then re-create                                    |
| `400` (other `sandbox*` codes)                  | The provisioner refused the request itself (`sandbox_tier_unavailable`, `sandboxes_count_invalid`, ...).                                                                                                                                                                     | `DELETE`, then re-create                                    |
| `409 workload_object_conflict`                  | An object under the workload's derived name in `moca-sandbox` is not this workload's.                                                                                                                                                                                        | An operator removes it                                      |
| `422 workload_refused`                          | The cluster refused the workload's objects: the admission policy (an operator's PodTemplate outside its rules, or a PVC class outside its allowlist) or an invalid object.                                                                                                   | An operator fixes the PodTemplate, then repeat, or `DELETE` |
| `400 workspace_size_too_small`                  | A mounted workload's `workspace.size` cannot hold the seed: the compressed bundle plus the revision once (`read-only`) or twice (`writable`), plus 10% and 16 MiB for the filesystem; checked by the worker before the hand-off.                                             | `DELETE`, then re-create with a larger `size`               |
| `400` (other `workspace*` and `storage*` codes) | The provisioner refused a mounted workload's `mount` or storage (`workspace_mount_invalid`, `workspace_size_invalid`, `storage_class_not_allowed`, ...): its `MOCA_WORKLOAD_MAX_STORAGE` or `MOCA_WORKLOAD_STORAGE_CLASSES` differs from the workers'. An operator mismatch. | `DELETE`, then re-create                                    |
| `503 seed_budget_full`                          | Every workload waiting to seed shares `MOCA_PROVISIONER_SEED_BUDGET_BYTES`, at most half of it per owner, and it (or the owner's half) is full. Has `Retry-After`.                                                                                                           | Repeat the activate                                         |
| `413 bundle_too_large`                          | The bundle is within the workers' `MOCA_CONTEXT_BUNDLE_MAX_BYTES` but over the provisioner's. An operator mismatch: the two must be equal.                                                                                                                                   | An operator aligns them, then repeat the activate           |
| `error: seed_bundle_missing` (on `GET`)         | Not an answer but the record's `error`: the provisioner no longer holds the bundle and pod 0 has not seeded. It restarted, or `MOCA_PROVISIONER_SEED_HOLD_S` (default 10 minutes) passed without a seed, for example with the claim Pending.                                 | Repeat the activate with the same revision                  |
| `502 provisioner_error`                         | The provisioner could not be reached, or Kubernetes failed behind it.                                                                                                                                                                                                        | Repeat the activate                                         |

A refusal no repeat can fix leaves the record `provisioning` with that `error`: `DELETE` (which
removes whatever was created) is the way out.

### Orphaned objects and kept volumes

A workload's StatefulSet, Service, Secret and PVC can outlive its record: a `DELETE` that answered
`202` and was never repeated, or a record lost or replaced. Every `MOCA_PROVISIONER_RECONCILE_S`
(5 minutes by default) the provisioner reads each workload's record from Redis, and deletes its
objects once the record is missing, `deleted`, `deleting` or of another generation, and all of them
are older than `MOCA_PROVISIONER_ORPHAN_GRACE_S` (10 minutes by default). It only deletes, and skips
(and logs) anything it cannot read as it wrote it. A `deleting` record still needs a repeated
`DELETE` to remove its Context and itself. Each Redis read is bounded by
`MOCA_PROVISIONER_REDIS_TIMEOUT_MS` (2 s by default); a read that times out skips that workload until
the next pass.

**A missing record never deletes a workload's storage.** It cannot be told apart from an emptied or
wrong Redis, so on a missing record the provisioner deletes the StatefulSet, Secret and Service
(freeing the sandboxes and the owner's cap) and keeps the PVC, logging `kept PVC <wl>: record missing`
on every pass. Only a `deleted` or `deleting` record, or one of another generation, deletes the PVC.
When most records are missing at once (at least two, and more than half of those it read), the pass
deletes nothing and logs `ORPHAN SWEEP ABORTED`: check Redis and `REDIS_URL` first.

**Kept PVCs count against the quota.** Nothing collects a kept PVC: it stays, and keeps counting
against `moca-sandbox`'s ResourceQuota (32 PVCs and 320Gi by default), until you delete it. Each
pass logs a summary, `N PVC(s) kept on missing records`. If kept claims pile up, new mounted
workloads fail to create their PVC. A kept PVC has no StatefulSet of the same name. To list the kept
ones, and to remove one once its workspace is known to be unwanted:

```bash
comm -23 <(kubectl -n moca-sandbox get pvc -l app=moca-workload-sandbox -o name | sed 's|.*/||' | sort) \
         <(kubectl -n moca-sandbox get sts -l app=moca-workload-sandbox -o name | sed 's|.*/||' | sort)
kubectl -n moca-sandbox delete pvc <wl>
```

A workload still being created can show up briefly too, between its PVC and its StatefulSet: run the
list again before deleting anything.

### Upgrading

**Workloads from versions that kept sandboxes in Context Service** are not released for you, because
Context Service no longer manages sandbox pools. Delete their Sandboxes and workspace PVCs with
`kubectl`, as the Context Service migration note describes (`docs/api.md`, "Removed: sandbox pools").
Then delete Moca's legacy workload records, which were stored in Redis without a TTL:

```bash
redis-cli --scan --pattern 'sh:workload:*' | xargs -r redis-cli del
```

Current workloads are stored under `sh:wl:` keys, which that pattern does not match.

**A lone `<wl>-attach` Secret.** A provisioner from before the orphan sweep deleted the Secret last,
so a delete that failed after the PVC can have left one behind. The provisioner cannot list Secrets,
so the sweep never sees it. List them, and delete each one whose workload `<wl>` has no StatefulSet
left (`kubectl -n moca-sandbox get statefulset <wl>` answers `NotFound`):

```bash
kubectl -n moca-sandbox get secret \
  -l app=moca-workload-sandbox,app.kubernetes.io/managed-by=moca-provisioner -L moca.dev/workload
kubectl -n moca-sandbox delete secret <wl>-attach
```

**Workloads created before `GET /workloads` existed** are not in their owner's index, so
`GET /workloads` and `mocactl workloads list` do not show them, and they have no `createdAt`.
Otherwise they work: `GET /workloads/{name}` reads them and `DELETE` deletes them and frees their
quota unit. There is no backfill, because the index is keyed by the owner's hash and the records
cannot be enumerated per owner. Each holds its quota unit until it is deleted by name. With Redis
access you can list every workload record directly:

```bash
# Administrative only: a keyspace scan, which no caller-facing route is allowed to do.
redis-cli --scan --pattern 'sh:wl:*'
```
