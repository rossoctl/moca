---
sidebar_position: 3
title: Logging in with an OIDC provider
description: Let Moca Sandbox users log in through your own OIDC provider instead of GitHub.
---

# Logging in with an OIDC provider

Use this page to let Moca Sandbox users log in through your OIDC provider (Keycloak, Dex, Entra ID,
your company's SSO) instead of GitHub's OAuth device flow, the default. The examples use a
placeholder issuer, `https://<issuer>`.

## How the flow works

For `mocactl sbx login`, nothing changes: it asks the control plane to start a login, opens the URL
it gets back, and polls. What differs is who completes the login in the middle:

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
`SBX_ALLOWED_SUBJECTS` and `SBX_ADMIN_SUBJECTS` take entries in that form. A mixed list of
`github:` and `oidc:` entries is accepted, so a GitHub enrollment survives the switch. The subject
grammar is in [Users, enrollment and roles](../reference/users-and-roles.md).

## Registering the application

Register an OIDC client with the provider with:

- **Redirect URI:** the control plane's public callback URL, on the **api** Route:
  `https://<api route host>/v1/auth/oidc/callback` (`SBX_API_HOST`). Providers match redirect URIs
  exactly, so use the URL the browser actually lands on.
- **Grant type:** authorization code, as a confidential client (the control plane holds the
  secret).
- **Scopes:** `openid email profile` (the default; override with `SBX_OIDC_SCOPE`).
- **Groups (optional):** to enroll users by group membership, the provider must put the user's
  groups in an `id_token` claim (w3id: `groups2`). See [Enrolling users by group](#enrolling-users-by-group).

The issuer is the provider's base URL. The provider must serve standard discovery
(`/.well-known/openid-configuration`) and sign `id_token`s with RS256.

## Configuring the control plane

Set these in the env file you pass to `deploy/sbx/setup.sh`, in place of `SBX_GITHUB_CLIENT_ID`:

```bash
SBX_IDENTITY_PROVIDER=oidc
SBX_OIDC_ISSUER=https://<issuer>
SBX_OIDC_CLIENT_ID=<registered client id>
SBX_OIDC_REDIRECT_URI=https://<api route host>/v1/auth/oidc/callback
SBX_ALLOWED_SUBJECTS=oidc:<sub>,oidc:<sub>
SBX_ADMIN_SUBJECTS=oidc:<your sub>          # optional: the admin role
```

`setup.sh` writes them to `moca-settings` as the control plane's `SH_OIDC_*` keys. The client
secret is never a setting. Before you run `setup.sh`, put it in a Secret named `moca-oidc`, key
`SH_OIDC_CLIENT_SECRET`, in the deployment's namespace. `setup.sh` never touches that Secret. For
example, from a file that holds only the secret:

```bash
kubectl create secret generic moca-oidc -n <namespace> \
  --from-file=SH_OIDC_CLIENT_SECRET=<file with the client secret>
```

Every input, with its rule, is in [Moca Sandbox settings](sandbox-service/settings.md#optional-inputs).

**One control-plane replica.** The control plane keeps each pending login in its own memory, so a
callback that lands on a different pod than the one that started the login does not find it. The
deployment runs one replica; keep it that way.

**Pending logins are capped.** At most 10,000 logins can be pending at once, and each client
address may hold at most 20 of them (`SBX_OIDC_MAX_PENDING_PER_SOURCE`). A client that loops gets
429 for its own share, while everyone else can still log in. An abandoned login holds its slot for
15 minutes.

**The client address behind the router.** The client address is the socket peer, or, behind a proxy
that appends to `X-Forwarded-For`, the entry `SBX_TRUSTED_PROXY_HOPS` names. The default, `1`, is
the OpenShift router: the api Route sets `haproxy.router.openshift.io/set-forwarded-headers: append`.
With `0`, every login shares the router's address, and the per-address cap limits the whole
deployment. Only trust a proxy that appends: one that passes a client's own header through lets the
client pick any address. Where every client arrives from one address anyway, set
`SBX_OIDC_MAX_PENDING_PER_SOURCE=0`. Set both in the env file: `setup.sh` rewrites `moca-settings`
whole, so a hand edit is overwritten at the next run.

## Enrolling users by group

A user must be enrolled to use sandboxes
([Users, enrollment and roles](../reference/users-and-roles.md#enrollment-and-the-admin-role)).
With OIDC, membership in one provider group can also enroll a user:

```bash
SBX_OIDC_GROUP_CLAIM=groups2        # the id_token claim carrying the user's groups
SBX_OIDC_ENROLL_GROUP=<group>       # membership in this group enrolls
```

- **It is decided at login,** from the verified `id_token`. Nothing is written to the members
  store and nothing needs syncing.
- **The mark rides the signed API token and the refresh family,** so a user who leaves the group
  stays enrolled until their next login.
- **A missing claim reads as no groups.** A claim that is absent, or not an array of strings,
  enrolls nobody; the login itself still succeeds, and the other enrollment sources still apply.
- **`SBX_OIDC_ENROLL_GROUP` needs `SBX_OIDC_GROUP_CLAIM`.** `setup.sh` refuses the group without
  its claim before it applies anything, as the control plane would refuse to boot.

## Logging in

`mocactl sbx login` is the same command. The terminal shows a URL and a code, and the browser asks
for the code. The user signs in at the provider (often through an existing SSO session), lands on
the Moca confirmation page, and enters the terminal's code there. The terminal then says
`logged in to the sandbox service as <name>`.

Everything after the login works as it does with GitHub: refresh rotation, sandbox tokens and
`mocactl sbx token`.
