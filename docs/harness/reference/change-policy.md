---
title: Moca Harness change policy
description: The parts of Moca's change policy that cover Moca Harness surfaces only, the data-plane API, its aliases and config bundles.
sidebar_position: 7
---

# Moca Harness change policy

Moca Harness follows the [Change policy](../../reference/change-policy.md): its rules, what counts
as breaking, the deprecation periods and the release notes apply here too. This page holds the
parts that cover Moca Harness surfaces only. Decisions keep the numbers they have in the shared
policy.

## What the policy covers

| Surface           | Where it is defined                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| The HTTP API      | [`docs/api/openapi.yaml`](../../api/openapi.yaml) (control plane), [`docs/api/harness-openapi.yaml`](../../api/harness-openapi.yaml) (data plane) |
| The `mocactl` CLI | [Command reference](cli-mocactl.md)                                                                                                               |
| Configuration     | [Configuration reference](../../reference/configuration.md): environment variables, ConfigMaps, `setup.sh` flags                                  |
| Stored data       | Config bundles, besides the Redis keys, credential envelope and token claims the shared policy lists                                              |

## What is the contract today

- **HTTP routes.** The route table in `packages/server/src/routes.ts` marks each route's `surface` as
  `client` or `internal`, and a contract test keeps the OpenAPI document and that table in step. Only `client` routes
  are described in the OpenAPI files. The harness document (`docs/api/harness-openapi.yaml`) says `version: 1.10.0`;
  the control-plane document's version and changelog are in the shared policy.
- **Aliases.** `/turn`, `/runs` and `/runs/status` are unprefixed aliases of `/v1/turn`, `/v1/runs` and
  `/v1/runs/status`: client routes, served by the same handler with the same auth, parameters, body and responses, and
  described in the harness document as aliases of the `/v1` routes (decisions 3 and 4). New features appear under `/v1` only.
  `/run-leaf` and `/run-leaf/status` are internal, marked `deprecated`, and log a warning once per process.
  `/workloads` is an operator surface, off unless enabled.
- **Configuration.** Parsing is strict in some places and lenient in others
  ([Configuration](../../reference/configuration.md#conventions)).
- **Stored data.** Each worker writes and checks the Redis schema-version key `sh:schema-version`, as the control plane
  and the relay do ([Version markers](#version-markers)).
- **Config bundles.** `BUNDLE_FORMAT_VERSION` is 1. A bundle carries it as a content entry, `format.json`, which the
  digest covers and the store keeps (the stored bundle still drops `lockfile.json`, which records the digest). The
  control plane refuses to store a bundle in a newer format (`400 invalid_request`, naming the version), and the
  harness refuses to apply one (a turn answers `422 config_bundle_unsupported`, naming it). A bundle without `format.json`, built before it existed, reads as version 1.

## The rules, for Moca Harness

- **Rule 3, deprecations visible at runtime.** `/run-leaf` already uses the mechanism: `deprecated: true` in the route
  table and the OpenAPI file, and a warning logged once per process.
- **Rule 5, upgrade order.** An example of an upgrade order the release notes call out: the harness before the control
  plane for config bundles.

### By surface

| Surface                               | Additive (allowed in a patch)                                               | Breaking                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Unprefixed aliases (`/turn`, `/runs`) | None: frozen, supported, no removal date. New features appear on `/v1` only | Removing one needs the same notice as any route                                                           |
| Config bundles                        | None without a format version that survives upload                          | A format change the previous release cannot read; readers fail loudly on a version they do not understand |

### Version markers

Besides `SCHEMA_VERSION` ([Version markers](#version-markers)), a
second marker guards a stored format. It too is bumped only by a change the previous release cannot
read, which is a breaking change under rule 2 and decision 8:

- **`BUNDLE_FORMAT_VERSION`** (config bundles). Readers accept their own version and every older one, and refuse a
  newer one. Upgrade the harness and the control plane before the clients that build bundles (`mocactl`, the
  promote tooling).

## Release notes

A release that names a Moca Harness deployment path as supported also satisfies the first Stable
criterion for that path ([Moca Harness maturity](maturity.md)).

## Decisions

| #   | Question                                       | Decision                                                                                                                                  |
| --- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 3   | The `/turn` and `/runs` aliases                | Keep them indefinitely as supported, frozen aliases of `/v1`; only `/run-leaf` and `/run-leaf/status` (already deprecated) are removed    |
| 4   | `GET /runs/status`                             | `GET /v1/runs/status` exists, and `/runs/status` is kept as an alias on decision 3's terms: supported and frozen, kept indefinitely       |
| 5   | `version` in the harness OpenAPI file (1.10.0) | As for the control-plane document: the version of the `/v1` contract; bump the minor for additive changes and the major only with a `/v2` |
| 7   | Config bundle format                           | A format version travels in the stored bundle, the harness checks it and fails loudly, and the previous version stays readable            |

Because of decision 7, the control plane does not need to avoid handing a `configRef` to an older harness: every
harness since v0.5.0 applies it, and a newer bundle format is refused loudly.
