---
sidebar_position: 4
---

# Promote a Claude Code workflow

> **Preview.** Workflow promotion is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [What to know](#what-to-know).

Promotion takes the skills and commands you iterated on locally in Claude Code and runs Moca Harness
sessions with them. `mocactl promote` packages them into a content-addressed **config bundle**,
uploads it through the control plane, and gives you its digest to start sessions on. You need no
cluster credentials: `mocactl` talks only to the control plane's `/v1` API.

## Before you start

- `mocactl` installed and logged in to a control plane (`mocactl login`; see
  [Install and run it](use-mocactl.md#install-and-run-it)).
- A directory with a `.claude/skills` and/or `.claude/commands` tree. `mocactl promote DIR` uploads
  those two trees.
- The operator upgrades the harness before the control plane. An older harness ignores the bundle
  reference, so turns would run without the skills and report no error.

## From the command line

```bash
mocactl promote DIR --dry-run     # build and print what would be uploaded, and its digest; needs no login
mocactl promote DIR               # print the preflight report, upload, print the bundle digest
mocactl run "prompt" --config DIGEST   # start a new session on that bundle
```

`promote` prints what it built and the preflight report (warnings go to stderr) **before**
uploading, then the digest to pass to `run --config` or `spawn --config`. A credential scan runs on
your machine before anything leaves it; a structural credential match stops the upload (exit `3`).
`--json` gives machine-readable output. The exit codes and the `--json` shape are in
[`promote` exit codes](../reference/cli-mocactl.md#promote-exit-codes).

## In the interactive UI

Inside `mocactl harness`, `/promote DIR` builds and uploads the bundle and **attaches it to the next
session you create**; a toast counts skills, commands and warnings. With exactly one inference
credential and no presets, the new-session overlay creates the session as soon as it opens, so
`/promote DIR` starts the session right away. `/promote --clear` drops the pending bundle.

## Manage your bundles

```bash
mocactl bundles list              # your own bundles, newest first, with the full digest
mocactl bundles delete DIGEST     # delete a bundle you promoted and free its budget
```

Stored bundles count against a per-account and a deployment-wide byte budget; an upload fails with
`429` when either is full. `bundles list` shows the digest, the bytes each bundle is charged (at least
4 KiB), when it was promoted and when it expires, so a digest you lost is recoverable. Each session
that uses a bundle extends its 30-day life. An admin may delete anyone's bundle. Sessions created on
a deleted bundle fail their next turn as for an expired one. Details are in
[`bundles list`](../reference/cli-mocactl.md#bundles-list).

## What to know

- **A session's bundle is fixed when it is created.** `--config` cannot be combined with
  `--session`, and the client never sends the bundle reference to the harness, so it cannot change
  mid-session. To use a different bundle, start a new session.
- **A missing or expired bundle fails.** Naming a digest that does not exist (or has expired) is
  refused when the session is created (`404 config_bundle_not_found`); a bundle that expires or is
  deleted later fails the next turn (`410 config_bundle_not_found`). The turn never runs without
  its skills.
- **A digest is a bearer capability.** Anyone who holds it can start a session on the bundle, so the
  preflight keeps bundles free of secrets.
- **Memory in a promoted run is read-only.** MCP servers and subagents are not promoted.

## Dispatch a promoted run from an orchestrator

The digest lives on the session. Create the session with the bundle (`POST /v1/sessions` with
`configRef`, which is what `mocactl spawn "PROMPT" --kind prompt --config DIGEST` does), and an
authenticated `POST /v1/runs` picks it up from the credential exchange. The body needs no
`configRef` at all:

```json
{ "sessionId": "run-1/item-1", "kind": "prompt", "prompt": "…" }
```

Only an **unauthenticated** `/v1/runs` names a bundle in the body, since it has no exchange to ask.
An authenticated caller may still send it, but it must match what its session records; anything
else, including a digest on a session that records none, is 400 `configRef_conflict`. One session
only ever names one bundle: a leaf and a `/v1/turn` turn of that session share it.

## The older harness-side path

A Claude Code slash command,
[`deploy/claude/commands/promote.md`](../../../deploy/claude/commands/promote.md), runs
`pnpm --dir <harness> promote` and writes straight to Redis over a tunnel you hold open. It needs
cluster access, so it does not fit a multi-user control plane, and this guide does not cover it.
Bundles it writes have no budget entry, so they do not appear in `mocactl bundles list`, and only an
admin can delete them.
