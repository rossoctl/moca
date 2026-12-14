---
title: Users and roles on Moca Harness
description: Who may log in on each control-plane route profile, what a Moca Harness user may do, and what is left behind when they go.
sidebar_position: 6
---

# Users and roles on Moca Harness

> **Preview.** Enrollment and the admin role are implemented but not yet declared Stable; interfaces
> and limits may change. Known limits: [Design limits](#design-limits).

Subjects, enrollment, the admin role, the installer token and the `members` stream are the same on
every route profile, and are described in
[Users, enrollment and roles](../../reference/users-and-roles.md). This page holds what differs on
the `harness` and `combined` profiles. The routes are summarized in the
[HTTP API guide](http-api.md#control-plane).

A subject is one tenant on these profiles too: sessions and credentials are owned by it, as
sandboxes and templates are.

## Who can change what

The actors are listed in [Who can change what](../../reference/users-and-roles.md#who-can-change-what).
On the `harness` and `combined` profiles:

| Actor             | Comes from                                      | May                                                                                                   |
| ----------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Installer token   | `SH_INSTALLER_TOKEN` (sandbox, combined)        | As on `sandbox`. It is not read on `harness`                                                          |
| API-granted admin | A grant on `/v1/subjects/{subject}/roles/admin` | Also read another user's sessions (`?owner=`)                                                         |
| Enrolled subject  | Any of the `enrolled(s)` terms                  | On `combined`: sandboxes and template writes                                                          |
| Logged-in subject | A login                                         | On `harness` and `combined`: sessions, credentials, bundles, and reads of templates, policy and quota |

With a members store, a grant, a revoke or a lapsed `until` takes effect at the subject's next
request on every profile.

## Who can log in on each route profile

`SH_ROUTE_PROFILE` decides which routes the control plane serves
([Configuration](../../reference/configuration.md#control-plane)):

| Profile             | Who gets a login                                                                        | Where enrollment is checked                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harness` (default) | Any GitHub account (or OIDC identity) that reaches it; test users if configured         | Nowhere: sessions are not gated by enrollment                                                                                                      |
| `sandbox`           | Enrolled subjects only, checked at login (before a login is issued) and at each refresh | Login, refresh, and the sandbox and template routes                                                                                                |
| `combined`          | Anyone, as on `harness`; test users if configured                                       | The sandbox routes, the template writes and a session's first use of a template build; store enrollment and API grants count there as on `sandbox` |

The `/v1/subjects*` routes are mounted on all three profiles and
answer `400` without a members store. On `harness`, enrolling a subject changes nothing it can do;
only the admin role matters there, and `mocactl sbx admin subjects` does not drive a harness
control plane, so call the API directly. A refusal is `403 not_enrolled`, and its message names the
caller's own subject for the operator to enroll.

A **test user** on `combined`: `mocactl sbx login --test-user N` logs it in (the login is open
there, as on `harness`), and the sandbox routes check enrollment, so the subject must be enrolled
in one of the three ways in
[Who can log in](../../reference/users-and-roles.md#who-can-log-in). Without one of them, the login
succeeds and `mocactl sbx up` answers `403 not_enrolled` naming `test:<n>`.

## When a user leaves

What happens on `sandbox` is in
[When a user leaves](../../reference/users-and-roles.md#when-a-user-leaves). On the other profiles:

| Thing                                 | After the user is unenrolled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Requests with a still-valid API token | On `combined` only the sandbox routes, the template writes and a session's first use of a build refuse                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| The login (refresh token)             | On `combined` and `harness` login stays open, so refresh still succeeds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Sessions (`harness`, `combined`)      | Not gated by enrollment: a logged-in subject keeps using its sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A session's turn grants               | Not gated by enrollment either. A refresh re-reads the session and stops once it is deleted; a grant already issued lives out `MOCA_GRANT_TTL_S` (300 s), since there is no revocation list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Notification sinks (`harness`)        | Not removed. The sink config, the webhook signing key and the ntfy token stay, the subject stays in the notifier's owner index, and events already in their stream are still pushed to their sink. Nothing new arrives, since they can no longer start a turn. `DELETE /v1/notifications` is the owner's own route, so an admin cannot clear it for them: to stop delivery deployment-wide, take the sink's host out of `MOCA_NOTIFY_ALLOW` -- the allowlist is re-checked on every delivery, not only at the `PUT`. That lever is deployment-wide, not per-subject: every remaining user with a sink on that host also stops being notified there -- their other sink, if it is on a host still listed, keeps working, and a user left with none is muted after `MOCA_NOTIFY_FAIL_MAX` passes until they re-`PUT` to a host still on the list. So it does not stop a leaver who also has a sink on another listed host |

On `harness` there is no way to remove a user from the control plane itself: see
[Manage multi-user sessions §6](../../operate/harness/multi-user.md#6-revoke-access). On any profile,
`mocactl logout --all` (`POST /v1/auth/revoke-all`) ends all of the caller's own logins, and no
route ends another subject's logins.

## Credentials and their lifetimes

The shared credentials are in
[Credentials and their lifetimes](../../reference/users-and-roles.md#credentials-and-their-lifetimes);
the session token is described in the [Security model](security-model.md#tokens). Their lifetimes
are the defaults of the [configuration](../../reference/configuration.md#control-plane) settings
named below. Moca Harness adds:

| Credential                          | Lifetime (default)                                                                | Renewed by                                | Ends                               |
| ----------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------- |
| Session token (`scope: turn:write`) | 300 s (`SH_SESSION_TOKEN_TTL_SECONDS`)                                            | `POST /v1/sessions/{id}/token`            | At expiry                          |
| Turn grants                         | `MOCA_GRANT_TTL_S` (300 s), never past the turn's cap (`MOCA_TURN_MAX_S`, 1800 s) | The worker refreshes them during the turn | At expiry only: no revocation list |

On the `harness` and `combined` profiles a refresh token is not ended by unenrollment, since login
stays open there.

## Design limits

The shared limits are in [Design limits](../../reference/users-and-roles.md#design-limits). Moca
Harness adds:

- **Turn grants have no revocation list**: `MOCA_GRANT_TTL_S` is their revocation latency.
- **No way to remove a user on `harness`**: login is open there, and enrollment gates nothing a
  session does.
