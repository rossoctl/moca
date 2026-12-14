---
sidebar_position: 3
---

# Redis backup and recovery

> **Preview.** Redis backup and recovery for Moca Harness on Kubernetes is not yet declared
> Stable; interfaces and limits may change. Known limits: [Backing up](#backing-up).

Use this page to plan for losing Redis on Moca Harness on Kubernetes: what Redis stores, what a
loss costs, how to back it up, and which Secrets to keep alongside it.

## How Redis is deployed

Redis is a single-replica StatefulSet running `valkey/valkey:9-alpine`, pinned by digest. (Valkey is
an open-source fork of Redis that speaks the same protocol; the resources keep `redis` names.) Its
data is on a `ReadWriteOnce` volume of **1Gi**, the PVC `data-redis-0`, from the cluster's default
StorageClass. `setup.sh` warns if there is no default class; without one `redis-0`
stays Pending. The generated configuration is exactly `requirepass`, `appendonly yes` and `dir /data`, plus,
with workload sandboxes on, one ACL user for `moca-provisioner` that may only `GET` workload records (`sh:wl:*`).

- **No `appendfsync`, `save`, `maxmemory` or eviction policy is set**, so Valkey 9 defaults apply.
  With AOF, that means a hard crash can lose about the last second of writes. Nothing is evicted.
- The container limit is **256Mi of memory**. The data can outgrow it before it fills the 1Gi
  volume, and Redis is then OOM-killed. Watch both.
- Only the supervisor, relay and control plane can reach port 6379, and `moca-provisioner` when workload sandboxes are on. The root filesystem is read-only; only `/data` is
  writable.
- The smoke test deletes `redis-0` and checks that a session survives the AOF reload.

The single-VM and Compose deployments keep Redis on a named volume (`moca-redis`) with AOF on, so sessions survive
a container restart, a re-run of `setup-vm.sh` and `docker compose down` followed by `up`. Removing the volume
(`podman volume rm moca-redis`, `docker compose down -v`) deletes them. See [Sessions and turns](../../harness/concepts/sessions-and-turns.md).

## What lives in Redis

| Data                                                                                          | Expires                                                         | If Redis is lost                                                                                                                |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Session logs (`session:<sid>`, `:seq`)                                                        | **Never**                                                       | Conversation history is gone                                                                                                    |
| Session ownership (`sh:cp:session:<sid>`, owner index)                                        | Never                                                           | Users no longer see their sessions                                                                                              |
| Refresh tokens (`sh:cp:refresh:*`)                                                            | 30 days idle, 90 days absolute                                  | Clients' refresh tokens are gone, so every client must log in again                                                             |
| Audit stream (`sh:cp:audit`, `:anon`)                                                         | Trimmed to about 1,000,000 / 100,000                            | Audit history is gone                                                                                                           |
| Config bundles and budget index                                                               | Bundles 30 days                                                 | Sessions on a promoted bundle fail with 410 `config_bundle_not_found` until re-promoted                                         |
| Detachable-turn logs (`sh:turn:*`)                                                            | `SH_TURN_LOG_TTL_S` (24 h)                                      | Re-attach to recent turns fails                                                                                                 |
| Leaf results (`leaf:result:<sid>[:<turnId>]`)                                                 | `LEAF_RESULT_TTL_SECONDS` (7 days)                              | Stored results are gone                                                                                                         |
| Async turn records and per-session index (`sh:cp:turn:<turnId>`, `sh:cp:session:<sid>:turns`) | `LEAF_RESULT_TTL_SECONDS` + 1 h, from the turn's terminal state | Async turn status reads 404; a session delete can no longer find the turns to clean up, so their results wait out their own TTL |
| Sandbox presence (`sh:sandbox:records`)                                                       | None                                                            | Rebuilt when sandboxes attach to the relay; restart the sandboxes after a Redis-only loss                                       |
| Affinity, detach marks, leases                                                                | Affinity 24 h; leases about 60 s                                | Pinning is lost; leases heal within seconds                                                                                     |

**Credentials are not in Redis.** Per-user credentials are Kubernetes Secrets in the `moca-credentials` namespace,
encrypted under `SH_CREDENTIAL_KEK`. Losing Redis leaves them intact; back up those Secrets too.

## Backing up

**Back up the Secrets first.** Losing Redis costs history; losing `moca-mu1` costs every stored
credential, with no way back. Export the Secrets after install and after every rotation, and keep
the copy encrypted and offline:

```bash
kubectl -n moca get secret moca-mu1 moca-redis moca-relay -o yaml > moca-secrets.yaml
kubectl -n moca-credentials get secrets -o yaml > moca-credentials.yaml
```

Add `moca-redis-provisioner`, `moca-relay-sandbox-tokens` and `moca-relay-tls` when your stack has
them (see [Secrets to back up separately](#secrets-to-back-up-separately)).

**Then snapshot the Redis volume.** If your storage supports CSI volume snapshots, take a
`VolumeSnapshot` of the PVC `data-redis-0` in namespace `moca` on a schedule. AOF is on, so a
snapshot taken while Redis runs restores like a crash: at most about the last second of writes is
missing. If your storage has no snapshots, run `redis-cli BGSAVE` in `redis-0` and copy
`/data/dump.rdb` out with `kubectl cp`.

Moca's tests do not cover a backup or a restore. Rehearse the restore on a non-production stack
before you rely on it.

**Plan retention.** Sessions never expire. Delete sessions you no longer need
(`mocactl sessions delete ID`, which also removes the log and stored leaf results), and watch Redis
memory against 256Mi and the volume against 1Gi.

## Restoring

To restore a volume snapshot: scale `statefulset/redis` to 0, delete the PVC `data-redis-0`,
create a PVC of the same name with the snapshot as its `dataSource`, and scale back to 1. Then
restart the sandboxes, so they write their presence records again:

```bash
kubectl -n moca-sandbox rollout restart statefulset/moca-sandbox
```

No other order is needed. The control plane and the supervisor reconnect to Redis on their own,
without a restart. The control plane retries forever, with the delay capped at 2 seconds. Its
`/readyz` reports 503 while Redis is down and recovers by itself. While Redis is down, session
routes return 503 `redis_unavailable` and credential routes keep working.

A restored copy loses everything written after it was taken: newer sessions, turns, refresh tokens
(those users log in again) and audit entries. If the restore lost the `sh:schema-version` key, set
it again ([Upgrades](upgrades.md#version-skew)).

## Secrets to back up separately

`setup.sh` creates every Secret in the table except the `moca-credentials` ones (`moca-redis-provisioner` only with
workload sandboxes on), once, and never rotates them; the per-user Secrets in `moca-credentials` are created by the
control plane at runtime. On OpenShift with microVM hosts, it also creates `moca-relay-sandbox-tokens`
and `moca-relay-tls`, which belong in the same backup.

| Secret                               | Contents                                                                                                                    | If lost                                                                                                                                                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `moca-mu1`                           | `SH_SESSION_TOKEN_PRIVATE_KEY`, `SH_SESSION_TOKEN_PUBLIC_KEYS`, `SH_CREDENTIAL_KEK`, `SH_EXCHANGE_TOKEN`                    | **Losing the KEK makes every stored credential unreadable**, with no way back without the old key. Losing the signing key invalidates every outstanding access and session token; a client that refreshes gets new ones |
| `moca-credentials` namespace Secrets | One encrypted Secret per user                                                                                               | Users must re-add their credentials                                                                                                                                                                                     |
| `moca-redis`                         | `REDIS_PASSWORD` (kept once generated), plus `REDIS_URL` and `redis.conf` re-derived from it on every run                   | Re-run `setup.sh`; restart Redis and its consumers                                                                                                                                                                      |
| `moca-redis-provisioner`             | `REDIS_PASSWORD` of `moca-provisioner`'s Redis user (kept once generated) and its `REDIS_URL`; only with workload sandboxes | Re-run `setup.sh` (it re-derives `redis.conf` and rolls Redis); restart `moca-provisioner`                                                                                                                              |
| `moca-relay`, `moca-relay-attach`    | Relay tokens                                                                                                                | Restart the relay, supervisor and sandboxes after a change                                                                                                                                                              |

### Rotating keys

- **Credential KEK:** `SH_CREDENTIAL_KEK` is a comma-separated ring, newest first. The newest key seals, and every key
  is tried to open, so a rotation prepends a new key, lets writes re-seal forward, and later drops the old key.
  Each entry is base64 that decodes to exactly 32 bytes (for example `openssl rand -base64 32`), and a credential sealed under a dropped key reads as an error. **`setup.sh`
  cannot do this**: it only fills missing keys, and deleting `moca-mu1` and re-running generates a _new_ KEK and
  destroys every stored credential.
- **Token signing key:** the verifier accepts a list of `<kid>:<public key>` entries, so a rotation publishes the new
  key beside the old, rolls the verifier, then switches signing. Deleting `moca-mu1` replaces the key with no overlap,
  which invalidates every outstanding access and session token. Refresh tokens are opaque values stored in Redis, and
  the refresh route takes no API token and mints new tokens with the current key, so a client that refreshes
  recovers without logging in again.
