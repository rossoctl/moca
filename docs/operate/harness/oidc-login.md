---
sidebar_position: 18
title: Logging in with an OIDC provider on Moca Harness
description: Let Moca Harness users log in to the control plane through your own OIDC provider instead of GitHub.
---

# Logging in with an OIDC provider on Moca Harness

This is the Moca Harness version of [Logging in with an OIDC provider](../oidc-login.md), which
covers Moca Sandbox. It configures the control plane's `SH_*` settings directly (`deploy/k8s`,
`deploy/vm`), and covers the combined profile and `mocactl login`.

Use this page to let users log in to the control plane through your OIDC provider (Keycloak, Dex,
Entra ID, your company's SSO) instead of GitHub's OAuth device flow, the default. The examples
use a placeholder issuer, `https://<issuer>`.

## How the flow works

For `mocactl`, nothing changes: it asks the control plane to start a login, opens the URL it gets
back, and polls. What differs is who completes the login in the middle:

```
mocactl                    control plane                  OIDC provider
  │ POST /v1/auth/device      │                                │
  │──────────────────────────>│ mint state + user code (15 m)  │
  │<── verificationUri + code─│                                │
  │                           │                                │
  │ browser opens the authorize URL ─────────────────────────>│
  │                           │                        user signs in
  │                           │<─── redirect: ?code&state ────│
  │                           │ exchange code (server-side),   │
  │                           │ verify id_token vs JWKS,       │
  │                           │ render "enter your code" page  │
  │                           │<─── ?confirm=<user code> ──────│
  │ POST /v1/auth/device/token│                                │
  │──────────────────────────>│                                │
  │<─── api token + refresh ──│                                │
```

The state token `mocactl` polls with works like a device code: single-use, time-limited, and
worthless until the control plane has verified a provider-signed `id_token` against it.
`mocactl` never sees the client secret or the authorization code. The exchange happens on the
server, at the control plane's `GET /v1/auth/oidc/callback`.

**The browser is bound to the terminal.** A verified `id_token` is not yet a login. The callback
page asks for a short code (`XXXX-XXXX`) that the control plane showed only in the terminal that
started the login. The login completes only when that code is typed (at most five tries). This
stops an attacker who starts a login and tricks a victim with a live SSO session into opening the
URL: the victim is asked for a code they have never seen.

Users who log in this way are named `oidc:<provider sub>` (the provider's stable `sub` claim).
`SH_ADMIN_SUBJECTS`, and on the sandbox and combined profiles `SH_ALLOWED_SUBJECTS`, take entries
in that form. The subject grammar and what each profile admits are in
[Users and roles on Moca Harness](../../harness/reference/users-and-roles.md).

## Registering the application

Register an OIDC client with the provider with:

- **Redirect URI:** the control plane's public callback URL. On OpenShift, that is the control
  plane's Route: `https://<cp-route>/v1/auth/oidc/callback`. Providers match redirect URIs
  exactly, so use the URL the browser actually lands on.
- **Grant type:** authorization code, as a confidential client (the control plane holds the
  secret).
- **Scopes:** `openid email profile` (the default; override with `SH_OIDC_SCOPE`).
- **Groups (optional):** to enroll users by group membership, the provider must put the user's
  groups in an `id_token` claim (w3id: `groups2`). See [Enrolling users by group](#enrolling-users-by-group).

The issuer is the provider's base URL. The provider must serve standard discovery
(`/.well-known/openid-configuration`) and sign `id_token`s with RS256.

## Configuring the control plane

```ini
SH_IDENTITY_PROVIDER=oidc
SH_OIDC_ISSUER=https://<issuer>
SH_OIDC_CLIENT_ID=<registered client id>
SH_OIDC_REDIRECT_URI=https://<cp-route>/v1/auth/oidc/callback
# The secret is a credential, not an env var in a committed file:
#   systemd: LoadCredential=SH_OIDC_CLIENT_SECRET:/path
#   k8s:     a Secret, mounted or resolved like the other CONTROL_PLANE_SECRETS
SH_OIDC_CLIENT_SECRET=<runtime secret>
SH_ADMIN_SUBJECTS=oidc:<your sub>          # optional: the admin role
```

On Kubernetes and OpenShift (`deploy/k8s`), put the control plane behind a TLS Route (the
redirect URI must be https), and pass the secret like the other control-plane secrets.

**Run one control-plane replica.** The control plane keeps each pending login in its own memory.
A callback that lands on a different pod than the one that started the login does not find it.

**Pending logins are capped.** At most 10,000 logins can be pending at once, and each client
address may hold at most 20 of them (`SH_OIDC_MAX_PENDING_PER_SOURCE`). A client that loops gets
429 for its own share, while everyone else can still log in. An abandoned login holds its slot for
15 minutes.

**Behind a proxy, set `SH_TRUSTED_PROXY_HOPS`.** The client address is the socket peer, or, behind
a proxy that appends to `X-Forwarded-For`, the entry `SH_TRUSTED_PROXY_HOPS` names. Without it,
every login shares the proxy's address, and the per-address cap limits the whole deployment.
`deploy/k8s/setup.sh` writes `1` by default (`deploy/sbx/setup.sh` uses `SBX_TRUSTED_PROXY_HOPS`
and `SBX_OIDC_MAX_PENDING_PER_SOURCE`), and every Route to the control plane sets
`haproxy.router.openshift.io/set-forwarded-headers: append`. Only trust a proxy that appends: one
that passes a client's own header through lets the client pick any address. Where every client
arrives from one address anyway, set `SH_OIDC_MAX_PENDING_PER_SOURCE=0`.

## Enrolling users by group

On the sandbox and combined profiles, a user must be enrolled to use sandboxes
([Users, enrollment and roles](../../reference/users-and-roles.md#enrollment-and-the-admin-role)).
With OIDC, membership in one provider group can also enroll a user:

```ini
SH_OIDC_GROUP_CLAIM=groups2        # the id_token claim carrying the user's groups
SH_OIDC_ENROLL_GROUP=<group>       # membership in this group enrolls
```

- **It is decided at login,** from the verified `id_token`. Nothing is written to the members
  store and nothing needs syncing.
- **The mark rides the signed API token and the refresh family,** so a user who leaves the group
  stays enrolled until their next login.
- **Egress credentials follow the refresh family.** The proxy's lookup runs without the user's
  token, so it counts the user as enrolled while one of their logins that carried the mark is
  still live. Once those logins are revoked or expire, the sandbox's credentials stop being
  injected.
- **A missing claim reads as no groups.** A claim that is absent, or not an array of strings,
  enrolls nobody; the login itself still succeeds, and the other enrollment sources still apply.
- **`SH_OIDC_ENROLL_GROUP` needs `SH_OIDC_GROUP_CLAIM`,** or the control plane refuses to boot. On
  Moca Sandbox, set them as `SBX_OIDC_GROUP_CLAIM` and `SBX_OIDC_ENROLL_GROUP`
  ([settings](../sandbox-service/settings.md#optional-inputs)).

## Logging in

`mocactl login` is the same command. The terminal shows a code, and the browser asks for it. The
user signs in at the provider (often through an existing SSO session), lands on the Moca
confirmation page, and enters the terminal's code there:

```
$ mocactl login
Open https://<issuer>/authorize?... and enter the code XY7C-K2M9
  (valid for 15 minutes, Ctrl-C to cancel)
logged in as alex@example.com
```

Everything after the login works as it does with GitHub: refresh rotation, API tokens, session
ownership and `mocactl auth token`.
