---
title: Opt-in features on Kubernetes
description: Turn on async fan-out, early workspace release, test users, the file credential store, and Moca Sandbox in the same namespace, on a Moca Harness Kubernetes stack.
sidebar_position: 9
---

# Opt-in features on Kubernetes

> **Preview.** Moca Harness on Kubernetes is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](kubernetes.md#limits).

Use this page to turn on features that are off by default on a Kubernetes stack. Each one is a
`setup.sh` input. Like every input it is sticky: set it once on a re-run, and set it to empty to
turn it off ([Re-running setup.sh](kubernetes.md#re-running-setupsh)).

| Feature                                                                                                 | Input                         | Targets                  |
| ------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------ |
| [Async fan-out](#async-fan-out-sh_async_drain)                                                          | `SH_ASYNC_DRAIN=1`            | all                      |
| [Release a deleted session's workspace](#release-a-deleted-sessions-workspace-sh_relay_release_control) | `SH_RELAY_RELEASE_CONTROL=1`  | `kind`, `kind-ci`, `ocp` |
| [Test users](#test-users-sh_test_users)                                                                 | `SH_TEST_USERS=N`             | all                      |
| [The file credential store](#the-file-credential-store-sh_credential_storefile)                         | `SH_CREDENTIAL_STORE=file`    | `ocp-single`             |
| [Moca Sandbox in the same namespace](#moca-sandbox-in-the-same-namespace---profile)                     | `--profile combined\|sandbox` | `ocp-single`             |

## Async fan-out (`SH_ASYNC_DRAIN`)

An orchestrator that dispatches many leaf turns and collects them later submits them to the
**control plane** and polls. It does not hold a connection per leaf. See
[Dispatch archetypes](../../harness/concepts/dispatch-archetypes.md) for when to use it.

No new workload is involved. With the setting on, each of the supervisor's ordinary workers also
runs a drain loop that claims one queued turn at a time and runs it. Everything it needs is already
on the pod.

### Turn it on

```bash
SH_ASYNC_DRAIN=1 deploy/k8s/setup.sh --target kind --skip-build
```

The settings hash rolls the supervisor as part of the apply. Only `1` and empty are accepted:
`SH_ASYNC_DRAIN=true` is refused rather than read as off. To turn it off, pass it set but empty
(`SH_ASYNC_DRAIN= deploy/k8s/setup.sh …`).

**Check that it is running,** on the admin port:

```bash
kubectl --context kind-moca -n moca port-forward svc/moca-supervisor 18081:8081 &
curl -s http://127.0.0.1:18081/metrics | jq '{async_queue_depth, async_oldest_age_ms}'
```

A **number** (even `0`) means the drain loop is running and reporting. `"NaN"` means it never
reported: the setting is off, or a prerequisite was missing and the worker said so and stayed off.
Read why with `kubectl -n moca logs deploy/moca-supervisor | grep '\[async\]'`.

**Under `MOCA_TENANCY=multi`**, a queued turn is handed short-lived grants instead of the user's
credential. The control plane then refuses to boot without `MOCA_GRANT_SIGNING_KEY`,
`MOCA_INFERENCE_ADDR`, and `MOCA_INFERENCE_URL` when the bind address is a wildcard. These manifests
wire none of them (no ConfigMap key and no Service port for the inference listener), so turning on
`multi` here needs a manifest change first. Even then, an async turn gets inference isolation but
not sandbox egress isolation.

### Submit and collect

All three routes are on the control plane and take the **API** token a `mocactl login` returns, not a
session token:

```bash
# 202 {"sessionId":"…","turnId":"t-…"} -- the queue carries the turn id and nothing else.
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"async":true,"kind":"prompt","prompt":"summarise README.md","idempotencyKey":"job-1"}' \
  "$CP/v1/sessions/$SID/turns"

# {"turnId","state","attempts"} always; "result" only once state is terminal, because a result
# written by a worker that then died is withheld until the reaper has ruled on it.
curl -s -H "Authorization: Bearer $TOKEN" "$CP/v1/sessions/$SID/turns/$TURN_ID"

# Cancel one that is still queued (409 turn_not_cancellable once a worker has it).
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$CP/v1/sessions/$SID/turns/$TURN_ID"
```

`idempotencyKey` **defaults to the session id**, so N async turns on one session collapse into the
first one. To fan out N leaves, use N sessions or N distinct keys.

Poll the turn route above, not the harness's `GET /runs/status`. That route never reports an async
turn: it answers `queued` forever, or returns the result of a synchronous `/v1/runs` leaf on the same
session, which looks like an answer.

### Watch it

On the admin port's `/metrics`, under `counters`, and as two top-level gauges:

| Reading                   | Means                                                                         |
| ------------------------- | ----------------------------------------------------------------------------- |
| `async_claims`            | leaves claimed by this pod's workers since they started                       |
| `async_reclaims`          | of those, the ones redelivered: a worker died holding one, or it was deferred |
| `async_dead_letters`      | of those, the ones that used up their attempts                                |
| `async_claim_denied_full` | claims this pod's workers refused because their admission cap was full        |
| `async_deferred_subject`  | entries handed back unrun because their owner was at `SH_TURNS_PER_SUBJECT`   |
| `async_queue_depth`       | queued turns                                                                  |
| `async_oldest_age_ms`     | age of the oldest queued turn                                                 |

- **The counters are one pod's**, not the deployment's. Each worker counts in its own memory and
  starts again at zero when it restarts. With more than one replica, add the pods up. The two gauges
  describe the one shared queue, so every pod reports the same numbers.
- **Read the two gauges as a pair.** Depth alone cannot tell a deep queue that drains fast from a
  shallow one that is stalled. A rising `async_oldest_age_ms` at a flat depth is a stall. These are
  the signals to set `replicas` by ([Scaling](kubernetes.md#scaling)).
- **`async_deferred_subject` rising while workers sit idle** is the per-owner cap pacing one
  submitter, which is fairness working. A deferred entry waits out the 90-second reclaim window
  before any worker takes it again, and it also counts in `async_reclaims`: subtract
  `async_deferred_subject` before you read a reclaim rate as workers dying. If it rises with no
  second owner submitting, `SH_TURNS_PER_SUBJECT` is too low.
- **A backlog of async turns alone is drained first in, first out**, so one owner's deep queue can
  run ahead of another's single turn. To cap an owner's running leaves across every pod, add
  `MOCA_ASYNC_RUNNING_PER_OWNER` to `moca-settings`, with the same value for every pod, then restart
  the supervisor yourself (`kubectl -n moca rollout restart deployment/moca-supervisor`): a key added
  by hand changes no settings hash.

### Limits

- **Width.** Each worker runs one queued leaf at a time, so the default two workers on one pod run
  two async leaves at once however deep the queue gets.
- **Caps.** The worker stops a leaf at `min(caps.wallClock, MOCA_TURN_MAX_S)` after it was dequeued,
  and enforces `caps.tokens` inside the run. Either one spent ends the turn `failed` with
  `result.reason: "budget"`. `caps.costUsd` is refused at submission.
- **No scheduled turns.** Nothing on this path starts a turn on a schedule.

The live smoke covers this path when the setting is on: it fans five leaves out over a stack that can
run two at once and requires all five to finish, then deletes the supervisor pod under a running leaf
and requires that leaf to finish on a second delivery (`attempts` ≥ 2). The second check assumes one
supervisor pod and skips with a `note` above `replicas: 1`.

## Release a deleted session's workspace (`SH_RELAY_RELEASE_CONTROL`)

A sandbox keeps a deleted session's workspace until its idle reclaim (`SH_WORKSPACE_IDLE`, 8 hours by
default). With this setting on, the control plane releases the workspace when the session is
deleted, through a control listener on the relay, to the sandbox the session last ran on.

```bash
SH_RELAY_RELEASE_CONTROL=1 deploy/k8s/setup.sh --target kind --skip-build
```

- It adds the relay's `MOCA_RELAY_CONTROL_ADDR`, the `sandbox-relay-control` Service on 9445, and a
  NetworkPolicy that admits only the control plane (`base/relay-release-control`).
- The release is best-effort, within 5 seconds, after the delete has committed. The delete neither
  waits for it nor fails because of it. Idle reclaim stays the backstop.
- A worker too old to release answers `release_unsupported`. The decision log records every outcome
  as `session_workspace_release`, with the session id and the worker (`no_worker` when the session
  never ran on one).
- Only `1` and empty are accepted. `--target ocp-single` refuses it.
- The listener's bearer token is generated once into the Secret `moca-relay-release`. Its digest is
  on both pod templates, so rotating it (delete the key and re-run) restarts the relay and the
  control plane.
- Setting it to empty turns the listener off and leaves the Secret, the Service and the two
  NetworkPolicies in place, unused.

## Test users (`SH_TEST_USERS`)

> **Preview.** Test-user logins are implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: dev and test only, container tier only, and on the sandbox profile only
> for subjects that are enrolled ([Moca Sandbox in the same namespace](#moca-sandbox-in-the-same-namespace---profile)).

Every normal login needs a person and a browser. `SH_TEST_USERS=N` adds N synthetic subjects,
`test:1` … `test:N`, that log in with a shared secret instead, so a script can test the multi-user
behaviour: each user spending only their own credential, and one user refused another's session. A
test user gets the same tokens, lifetimes, roles (`SH_ADMIN_SUBJECTS`) and audit trail as a GitHub
user.

**It is off unless you ask for it,** and gated by a secret, because the endpoint issues a real login
for any test subject. `POST /v1/auth/test-token` answers 404 while `SH_TEST_USERS` is unset. On the
sandbox profile, a count whose subjects nothing enrols is refused at boot.

### Turn it on

On `--target ocp`, the shared-cluster target, it also needs
`SH_TEST_USERS_ACK=i-know-this-is-not-for-production`, so a stale export cannot leave a
password-gated login on a cluster other people use.

```bash
export LOG_DIR=/tmp/moca; mkdir -p "$LOG_DIR"
SH_TEST_USERS=10 SH_GITHUB_CLIENT_ID=<client id> SH_SINGLE_NAMESPACE=<ns> \
  deploy/k8s/setup.sh --target ocp-single --skip-build \
  --image <registry>/moca:<tag> --sandbox-image <registry>/moca-remote-worker:<tag> \
  >"$LOG_DIR/setup.log" 2>&1; echo "EXIT:$?"
```

**Look for:** `WARNING: SH_TEST_USERS=10: test:1..test:10 can log in with the shared secret`, and
either `generated SH_TEST_USER_SECRET` or nothing (a re-run keeps the stored secret and never rotates
it). The secret lives in its own Secret, `moca-test-users`, and reaches the control plane as a file,
never an environment variable. To give your own, set `SH_TEST_USER_SECRET=<at least 16 characters>`.
`SH_TEST_USERS=` turns the feature off and deletes the Secret.

Read the secret:

```bash
kubectl -n <ns> get secret moca-test-users -o jsonpath='{.data.SH_TEST_USER_SECRET}' | base64 -d
```

**Check the gate first.** On a stack where `SH_TEST_USERS` is unset, this must answer `404`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' \
  -d '{"index":1}' http://127.0.0.1:8090/v1/auth/test-token
```

### Log in as one test user

The secret travels in `MOCA_TEST_USER_SECRET`, never a flag, which would land in the shell history
and in `ps` listings.

```bash
export MOCA_TEST_USER_SECRET=<the secret>
mocactl --control-plane-url http://127.0.0.1:8090 login --test-user 3
# logged in as Test User 3 (test:3)
```

### Test N users

`deploy/k8s/test-users.py` drives N users (default 10, `--users N`) through real `mocactl`
commands, then checks the cross-user behaviour. `--api` runs the same checks straight against the
HTTP API, which separates a client bug from a server one.

```bash
export MOCA_TEST_USER_SECRET=<the secret>
./deploy/k8s/test-users.py --users 10 --control-plane-url http://127.0.0.1:8090
./deploy/k8s/test-users.py --users 10 --api --json
```

**Look for:** `users 10/10 fully ok; cross-user 4/4` and `RESULT: PASS`.

Each user gets its own `XDG_CONFIG_HOME`, because `mocactl` keeps one login per configuration
directory (`mocactl --profile NAME` is the other way to separate them). That is also what makes
`--jobs` safe. Every step is timed, and the report ends with per-step percentiles; with `--json`,
the JSON document is the only thing on stdout. Compare timings only between runs with the same
`--api`, `--users` and `--jobs`, and only runs that passed.

To confirm that each turn spent its own user's credential (the audit records credential **names**,
never values):

```bash
kubectl -n <ns> exec redis-0 -- sh -c \
  'redis-cli --no-auth-warning -a "$REDISCLI_AUTH" XREVRANGE sh:cp:audit + - COUNT 300' |
  grep -A1 '^subject$' | grep '^test:' | sort -u    # ten distinct subjects
```

**Stop any `port-forward` on the harness port (`8080`) and on `18090` before you run `smoke.sh`.** It
binds `18090` itself and reaches the harness at the URL the control plane advertises, so a leftover
forward makes every `/turn` answer 404.

## The file credential store (`SH_CREDENTIAL_STORE=file`)

By default, the control plane keeps each user's credentials in a Kubernetes Secret of their own
(`sh-cred-<hash>`). In a shared namespace that has two costs:

- **A `secrets` ResourceQuota caps the users.** Every user who has stored a credential holds a
  Secret, and the namespace's other Secrets count too. With `secrets: 50`, a 50-user test fails at
  about the 25th user with `503 credential_unavailable`.
- **Every read and write runs `kubectl`.** That takes about 250 ms alone, and 2–3 seconds each under
  10 concurrent requests on the control plane's 0.5-CPU limit.

`SH_CREDENTIAL_STORE=file` keeps each user's credentials as one file on a 1 GiB ReadWriteOnce PVC,
`moca-credentials`, under the same envelope encryption (`overlays/ocp-single/file-credentials`). The
control plane then rolls with `Recreate`, since the volume cannot attach to a second pod.

```bash
SH_CREDENTIAL_STORE=file ... bash deploy/k8s/setup.sh --target ocp-single
```

`SH_CREDENTIAL_STORE=kubernetes` (or empty) switches back. It applies to the `harness` and
`combined` profiles; `--profile sandbox` stores no credentials, so the pair is refused.

**A switch does not move stored credentials**, and `setup.sh` warns when you switch. Users store
them again with `mocactl credentials`. The other store is left in place, so switching back finds
what was there.

## Moca Sandbox in the same namespace (`--profile`)

`--target ocp-single` can also serve **Moca Sandbox** (the `mocactl sbx` commands) from the same
namespace, beside Moca Harness or instead of it. This is for development and testing. To run Moca
Sandbox for real, with microVM isolation, see [Install Moca Sandbox](../sandbox-service/install.md).

| `--profile`         | Serves                     | Moca Harness session routes |
| ------------------- | -------------------------- | --------------------------- |
| `harness` (default) | Moca Harness sessions only | yes                         |
| `combined`          | both                       | yes                         |
| `sandbox`           | Moca Sandbox only          | no                          |

It needs [Routes](kubernetes-openshift.md#routes-sh_route_domain) (`SH_ROUTE_DOMAIN`), because an
`sbx` client reaches the Exec path over its own Route, and `SH_ALLOWED_SUBJECTS`: who may use the
sandbox routes, besides admins.

```bash
SH_SINGLE_NAMESPACE=<ns> SH_ROUTE_DOMAIN=<domain> SH_ALLOWED_SUBJECTS=github:<id> \
  deploy/k8s/setup.sh --target ocp-single --profile combined
```

An identity provider is still required: `SH_GITHUB_CLIENT_ID` or `SH_OIDC_ISSUER`. Test users are
an extra login path, never a substitute; with neither, the control plane is installed at 0 replicas
and the run says so.

### What it adds

- ConfigMap `sbx-settings`: the template list, the Exec endpoint and its CA, and the token issuer.
- Secret `sbx-token-keys`: the signer's public keys, so the relay can verify sandbox tokens. Its
  digest is on the relay's pod template, so rotating the signer restarts the relay.
- Secret `sbx-exec-tls`, a `tls-exec` ghostunnel sidecar on the relay, and a passthrough Route
  `sbx-exec` at `moca-exec-<ns>.<domain>`.
- `deployment/sbx-worker`: the container worker the generated `default` template names, with the
  NetworkPolicies it needs to resolve DNS, reach the relay's attach port, be reached by the router,
  and be accepted by the relay.

The run waits for the worker to appear in the relay's presence records, not just for its pod to be
Ready, so it does not report success on a stack where `sbx run` answers `no live worker`.

The Exec Route is TLS passthrough, so it needs a certificate for its own host. `setup.sh` generates
a self-signed one and ships it to every `sbx` client as `SH_SANDBOX_EXEC_CA`. An existing
`sbx-exec-tls` Secret is never replaced, so you can install your own pair by hand; then restart the
relay yourself.

The profile is sticky. `--profile harness` removes every one of those objects by name, except the
Secret `sbx-exec-tls`, which may hold a certificate you supplied.

### The sandbox-only profile

`--profile sandbox` installs the Moca Sandbox half with none of Moca Harness's:

```bash
SH_SINGLE_NAMESPACE=<ns> SH_ROUTE_DOMAIN=<domain> SH_ALLOWED_SUBJECTS=github:<id> \
  deploy/k8s/setup.sh --target ocp-single --profile sandbox
```

- The control plane serves the sandbox routes only. It stores no inference credentials, so it runs
  without a credential store or credential KEK.
- `moca-supervisor` is installed at **0 replicas** rather than deleted, so switching back to
  `combined` is a replica change.
- Redis, the relay with its exec sidecar, and `sbx-worker` still run.
- `SH_SANDBOX_COUNT` defaults to **0** on a first install of this profile. A stored count wins, as
  for every sticky input, so a stack switched between profiles keeps its count, and the run warns
  when that leaves a pool nothing uses, or a `combined` stack with no sandboxes. Pass
  `SH_SANDBOX_COUNT` to change it.
- With `SH_ROUTE_DOMAIN` set, `Route/moca` (`moca.<domain>`) still exists but has no pods behind it,
  so the router answers **503**. Use the control-plane and Exec Routes
  (`moca-control-plane.<domain>`, `moca-exec-<ns>.<domain>`).

To let a range of test users use the sandbox, enrol the whole range rather than listing each one in
`SH_ALLOWED_SUBJECTS`:

```bash
SH_TEST_USERS=1000 SH_SANDBOX_TEST_USERS_ENROLLED=true   # test:1..test:1000 may use sbx
```

### What it does not give you

- **No isolation between sandboxes.** One `sbx-worker` pod backs the `default` template, so every
  sandbox made from it shares a container, a user ID and a `/workspace` mount. Each sandbox's Exec
  starts in its own `/workspace/<sandbox-id>`, but one sandbox can read another's by relative path,
  across users too. Isolation between sandboxes needs the microVM tier.
- **No template store**, so `sbx quota` and template publishing fail.
- **`sbx up`'s files are not what `sbx run` sees.** A push writes into the worker's shared workspace
  root (`/workspace/app.py`), while an Exec starts in `/workspace/<sandbox-id>`. So `push`, `pull`
  and an Exec disagree about the workspace, and an agent pointed at this sandbox sees an empty tree.
  `login`, `create`, `run`, `list` and `rm` work.
