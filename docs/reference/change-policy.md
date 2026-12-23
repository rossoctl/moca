---
sidebar_position: 3
---

# Change policy for the API, CLI and configuration

This policy says what may change in Moca's API, CLI, configuration and stored data, and how much
notice you get. It is the "stated change policy" that [Maturity and lifecycle](maturity-and-lifecycle.md) requires
for Stable.

## What the policy covers

| Surface                   | Where it is defined                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| The HTTP API              | [`docs/api/openapi.yaml`](../api/openapi.yaml) (control plane)                                                       |
| The `mocactl` CLI         | [`mocactl sbx` command reference](../sandbox/reference/cli-sbx.md)                                                   |
| Configuration             | [Moca Sandbox settings](../operate/sandbox-service/settings.md): environment variables, ConfigMaps, `setup.sh` flags |
| The sandbox wire contract | `proto/sandbox/v1` (the `Attach` and `Exec` services)                                                                |
| Stored data               | Redis keys, the credential envelope, token claims                                                                    |

It applies to **Stable** surfaces. A **Preview** surface may change at any time, but changes are listed in the release
notes. A **Legacy** surface does not change except for security and breakage fixes
([labels](maturity-and-lifecycle.md#labels)).

## What is the contract today

- **HTTP routes.** The control-plane document (`docs/api/openapi.yaml`) says `version: 1.63.0`, and every change to it
  is listed in the
  [API changelog](https://github.com/rossoctl/moca/blob/main/docs/api/CHANGELOG.md). The `/v1` prefix is the only
  version marker on the wire.
- **`mocactl`.** The version is injected at build time (a release tag, `edge-<sha>`, or `dev`). `--help` is global,
  exit codes are documented, and `--json` outputs are structured.
- **Configuration.** Variables keep historical prefixes (`SH_*`, `KAGENTI_*`, `MOCA_*`). Parsing is strict in some
  places and lenient in others.
- **Wire contract.** `sandbox/v1` has been extended additively (for example the `workspace_key` field on `Exec`).
- **Stored data.** Redis holds a schema-version key, `sh:schema-version` (`SCHEMA_VERSION`, 1, in
  `packages/control-plane/src/schema-version.ts`). The control plane and the relay write it when it is
  absent and check it once Redis answers: a version newer than the process knows, or a value that is not a version,
  makes the process log the reason and exit. An older version is accepted and left as it is, because a release must
  read what the previous one wrote. New fields are still handled by tolerant reads. The credential envelope is
  versioned (`v1.` prefix). Token claims are read from the control plane's tokens by the components that verify them, such as the relay.
- **Releases.** Tags are `v0.x.y`, so by semantic-versioning convention anything may change between minor releases.

## What counts as breaking

A change is **breaking** if a correct client or operator built against the previous behaviour can stop working:

- removing or renaming a route, field, query parameter, flag, environment variable or exit code;
- changing a field's type or meaning, a status code, or the meaning of an error code;
- narrowing the values a request accepts, or newly requiring a field, flag or variable;
- changing a default so that behaviour, capacity or security posture changes;
- changing a persisted format so the previous version cannot read data the new one wrote.

Not breaking: adding an optional field, route, flag, variable or error code. **Clients must therefore ignore unknown
response fields and tolerate unknown error codes.** Text output meant for people (log lines, `mocactl` prose, error
`message` strings) is not a contract; the structured fields are.

## The rules

1. **Within a release series** (`0.N.x` patch releases), Stable surfaces change only additively and with fixes. A
   breaking change waits for the next minor release.
2. **A breaking change to a Stable surface is deprecated first.** The deprecation is announced in the release notes
   and in the docs (a banner on the page), and the surface keeps working for the **longer of one minor release and the
   period below** before it may be removed. The removal's release notes cite the deprecation.

   | Surface                                        | Minimum period |
   | ---------------------------------------------- | -------------- |
   | HTTP API, `sandbox/v1` wire contract           | 90 days        |
   | `mocactl`, configuration, anything else Stable | 30 days        |

3. **Deprecations are visible at runtime where possible.** Routes get `deprecated: true` in the route table and the
   OpenAPI file, and log a warning once per process. Flags and variables get a
   one-line warning on use.
4. **Renames keep the old name working** for the deprecation period. Existing prefixes (`SH_*`, `KAGENTI_*`, `MOCA_*`)
   are not renamed in bulk; a rename is a breaking change like any other.
5. **A new required variable, or a changed default, is called out in the release notes under "Upgrade notes"**, with
   the order of upgrade when order matters.
6. **A security fix may break a surface without notice**, and the release notes say so.

### By surface

| Surface           | Additive (allowed in a patch)                                          | Breaking                                                                                                                  |
| ----------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| HTTP API, `/v1`   | New optional fields, routes, error codes                               | Removing or retyping anything; a new required field. Introduce `/v2` for a real break, or deprecate and remove per rule 2 |
| `mocactl`         | New commands, flags, `--json` fields                                   | Removing a flag or command, changing an exit code or a documented `--json` field                                          |
| Configuration     | New optional variables with a safe default                             | Removing or renaming a variable; a new required one; a default that changes capacity or security                          |
| `sandbox/v1` wire | New fields and calls (additive, as `workspace_key` and `Release` were) | Anything else: introduce `sandbox/v2` and keep `v1` for the deprecation period                                            |
| Stored data       | New keys and new fields that older code ignores                        | A change the previous release cannot read. Stored data must be readable by the previous release                           |

### Version markers

A marker guards the stored format, and it is bumped only by a change the previous release cannot read, which is a
breaking change under rule 2 and decision 8:

- **`SCHEMA_VERSION`** (Redis). Absent, it is written; equal or older, the process runs; newer, it exits. A release
  that bumps it decides whether its processes raise the stored value (and so lock the previous release out) and how
  existing keys are read; that is one branch of `checkSchemaVersion`. Until then, a rollback across releases that share
  a version needs no step, and a rollback past a bump is not supported. Absent, with any `sh:` data, means version 1:
  every release before the key existed wrote version-1 data. The check reads first and writes only an absent key, so
  a Redis that refuses writes (full under `noeviction`, a read-only replica, an ACL without `SET`) still has its
  stamp checked; a refused write on an absent key is logged once and retried, and the process runs on. The key has no
  TTL, so it needs a `noeviction` or `volatile-*` eviction policy: under `allkeys-*` it can be evicted, and after a
  `FLUSHALL` or a restore that lost it the next process stamps its own version, which after a bump could put an old
  version over newer data. Re-stamp it after such a restore (`SET sh:schema-version <version>`).

## Release notes

Every release states: breaking changes, deprecations and their removal release, new required configuration, upgrade
order requirements, and which paths are Preview, Stable or Legacy at that release. A release that names a
deployment path as supported also satisfies the first Stable criterion for that path.

## Decisions

The decisions keep their numbers, because release notes and the API changelog cite them by number.
Decisions 3, 4 and 7 cover surfaces these docs do not describe, so they are not listed here.

| #   | Question                                                                         | Decision                                                                                                                                                                                                     |
| --- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Unit of notice                                                                   | The longer of one minor release and the period in rule 2 (releases have come about two weeks apart, so releases alone are too short)                                                                         |
| 2   | Deprecation period                                                               | 90 days for the HTTP API and the sandbox wire contract; 30 days for the CLI, configuration and anything else                                                                                                 |
| 5   | `version` in the OpenAPI file (control plane 1.63.0, in `docs/api/openapi.yaml`) | The version of the `/v1` contract: bump the minor for additive changes and the major only with a `/v2`; every change is in the [changelog](https://github.com/rossoctl/moca/blob/main/docs/api/CHANGELOG.md) |
| 6   | Stored-data compatibility                                                        | Readable by the previous release, no migrations yet; a schema-version key in Redis guards the first change that needs one                                                                                    |
| 8   | Who approves a breaking change                                                   | A breaking change to a Stable surface needs a recorded design decision and sign-off from the owner in `CODEOWNERS` for the affected area                                                                     |
