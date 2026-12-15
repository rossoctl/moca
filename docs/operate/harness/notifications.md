---
title: Subagent notifications
description: Let Moca Harness users get a webhook or ntfy push when a subagent pauses or finishes, and the operator settings that bound it.
sidebar_position: 16
---

# Subagent notifications

> **Preview.** Subagent notifications are implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](#limits).

Use this page to let Moca Harness users get a push (a webhook or an ntfy message) when one of
their subagents pauses, fails or finishes. You turn it on for the deployment; each user then
configures their own sink.

## Turn it on

Notifications are off until you set `MOCA_NOTIFY_ALLOW` on the control plane. It is a
comma-separated `host[:port][/prefix]` allowlist of the sinks users may name. It is the only control
that stops a user-supplied sink URL from reaching your instance metadata service, Redis or the
kube API from inside the control plane, so list only the hosts you mean. A malformed entry stops
the control plane from booting.

The allowlist is checked again on every delivery, not only when a user stores a sink. Taking a
host out of the list stops the sinks already saved under it:

- That sink is skipped. The user's other sink, if its host is still listed, keeps working.
- With no listed sink left, deliveries fail. After `MOCA_NOTIFY_FAIL_MAX` failures the user is muted
  for an hour; `failures` and `mutedUntil` on `GET /v1/notifications` show it.
- The user gets back by sending a new `PUT` that names a listed host. That also mints a **new**
  `webhookSecret`, which they must install at their receiver, or every delivery fails verification
  and they are muted again.
- A user left with one working sink is told nothing. `GET` does not show the allowlist, and only
  you can widen it again.

## Configure a sink (each user)

Each user stores their own sink with `PUT /v1/notifications`:

```bash
curl -s -X PUT "$MOCA_URL/v1/notifications" -H "authorization: Bearer $TOKEN" -d '{
  "sinks": [{"kind": "webhook", "url": "https://hooks.example.com/moca"}],
  "states": ["paused", "failed", "lost"]
}'
```

The response's `webhookSecret` is shown **once**, by the `PUT` that mints it. No route reads it
back, and a later `PUT` rotates it.

An `ntfy` sink takes a `topic`, and optionally a `token`, instead of a signing key:

```bash
curl -s -X PUT "$MOCA_URL/v1/notifications" -H "authorization: Bearer $TOKEN" -d '{
  "sinks": [{"kind": "ntfy", "url": "https://ntfy.sh", "topic": "my-moca-abc123"}]
}'
```

Without `token`, ntfy publishes anonymously. On a public server the topic name is then the only
secret, so pick one that is hard to guess.

- A new `PUT` that omits `token` keeps the stored one.
- A `PUT` that omits `token` and points the sink at a **different host** is refused, because the
  token was for the old server. Send `token` again when you move an authenticated sink. To move it
  and publish anonymously, `DELETE /v1/notifications` first.
- `GET /v1/notifications` reads the configuration back, never the secrets.
  `DELETE /v1/notifications` removes it and both stored secrets.

## Verify a webhook delivery

A webhook receiver checks each delivery:

1. Recompute `HMAC-SHA256(key, "<timestamp>.<rawBody>")` over the exact bytes received.
2. Compare it with the hex in `X-Moca-Signature: sha256=<hex>`, using a constant-time compare
   (such as `timingSafeEqual`).
3. Reject an `X-Moca-Timestamp` more than a few minutes old. The timestamp is inside the signed
   string, so a captured body cannot be replayed later under a fresh header.

## Limits

Beyond the allowlist, two deployment-wide limits apply:

- `MOCA_NOTIFY_MIN_INTERVAL_S` (default `5`) and `MOCA_NOTIFY_PER_HOUR` (default `60`) bound how
  often one user is notified. Past the hourly cap, the user is muted for the rest of that hour
  rather than sent an hour-old backlog.
- `MOCA_NOTIFY_FAIL_MAX` (default `10`) mutes a user for an hour after that many _consecutive_
  failed deliveries (a wrong URL, a dead receiver). A new `PUT` of the configuration ends either
  kind of mute.

A push for a gate links to an approval page that does not exist yet, so the link answers 404.
Answer the gate from `mocactl` or the TUI.

When a user leaves, their sink configuration stays and is still delivered to; see
[Users and roles on Moca Harness](../../harness/reference/users-and-roles.md#when-a-user-leaves).
