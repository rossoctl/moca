# `sbx` scoped egress credentials: limit a credential to some of the owner's sandboxes — Design

Version: 0.3 — December 21, 2026
v0.2 settles the two open items (§12) and records the builder review: the Kubernetes store refuses
scopes, `mocactl` proves support before a scoped write, and `--here` handles older bindings.
v0.3 (PR #1416 review): a rotation's `put` re-attaches the stored scope inside its write, and an
entry with both shapes is unreadable, not unscoped (§3.2, §9).
Status: Implemented (control plane and mocactl); live acceptance passed 2026-12-21.
Issue: [#1411](https://github.com/rossoctl/moca/issues/1411).
Decision record: [ADR-0053](../adrs/0053-sbx-egress-credential-scopes.md).
Builds on (reuse, no redesign):

- [SBX0.2b egress credentials](2026-10-26-sbx-egress-credentials-design.md) (ADR-0046): the
  `sandbox-egress` consumer, destinations `host[:port][/prefix]`, `POST /v1/egress/credential`,
  `moca-egress`'s `(sandbox, host)` cache, `mocactl sbx credentials`.
- [MU1](2026-09-08-multi-user-control-plane-design.md) §6: the `CredentialStore` and its three
  stores (file, Vault, Kubernetes Secret).
- [SBX0](2026-10-15-sbx0-internal-sandbox-service-design.md): the sandbox record and its `labels`,
  set only at creation.
- `mocactl sbx up`'s `project` label (one per worktree), which `up` finds and replaces its
  sandbox by.

## Decision summary

- A `sandbox-egress` credential gains an optional **scope**: a list of label selectors. A
  credential with no scope reaches every sandbox of its owner, as today. A scoped credential
  reaches only the sandboxes whose labels match one of its selectors.
- Scopes name **labels, never sandbox ids**. By default a grant targets the `project` label `sbx
up` sets for the current worktree, so the grant carries over to every sandbox `up` later creates
  there.
- **Scoped beats unscoped**, per destination, after the longest-prefix rule. A user keeps a
  read-only token unscoped for every sandbox and adds a write token scoped to one project.
- The one-credential-per-destination rule becomes **per level**: two unscoped credentials, or two
  scoped credentials with the same selector, still cannot share a destination. Anything the write
  check cannot rule out fails closed at lookup: the sandbox gets no token.
- A control plane or `mocactl` that does not know scopes **never serves a scoped credential as
  unscoped**: scoped entries are stored so that today's readers see no destinations (§3.2), and
  `mocactl` checks that the control plane stored the scope before it reports success (§4.4).
- The change is in the control plane and `mocactl` only. `moca-egress`, the proto, the relay and
  the worker do not change.

## 1. Problem

A user's `sandbox-egress` credentials reach every live sandbox they own. The request that started
this (#1411): _"I would like to have two different GitHub tokens for moca sandbox, with different
scopes, for different actions."_ The case is **same URL, different intent**. Agent session A works
in sandbox A on read-only tasks and should reach GitHub only with a read-only token. Agent session
B works in sandbox B and pushes, so it gets a write token. Both tokens hold `github.com` and
`api.github.com`.

Today this cannot be set up. Two credentials cannot hold the same destination, and if they could,
the proxy sees only the URL and cannot tell which token a request means. Path prefixes split tokens
by org or repository (`github.com/acme` vs `github.com/me`), but not by intent on the same URL, and
not for endpoints that carry no repository (`api.github.com/graphql`, `/user`, `/search`).

What scoping protects against: an agent in sandbox A that goes wrong (prompt injection, a bad tool
call) cannot push, merge or delete as the user. The token never enters the guest either way, so
this narrows which sandboxes can **use** a credential through the proxy, not which can steal it.

### 1.1 Current state (`rossoctl/main` @ `b6857a7a`)

- **Lookup.** `POST /v1/egress/credential` loads the sandbox record (step 2,
  `packages/control-plane/src/egress-handlers.ts:76`), so `rec.labels` is in hand. Step 3
  (`:117`) collects one element per (credential, matching destination entry) from
  `credentials.list(owner)`, sorts by port, prefix length, prefix and name, and refuses two
  elements with the same `(port, pathPrefix)` as `destination_ambiguous` (`:154`), audited
  `egress_credential_refused`.
- **Write.** `putCredential` (`packages/control-plane/src/handlers.ts:1587`) refuses an egress
  credential that holds a destination entry another of the subject's egress credentials holds
  (`destination_conflict`, `:1603`–`:1613`). It answers `204` with no body. `PUT` replaces the whole
  credential.
- **Descriptor.** `CredentialDescriptor` (`packages/control-plane/src/credential-store.ts:105`) is
  `{name, kind, consumer, destination: {hosts}, binding, endpoint}`. `CredentialStore`
  (`:128`) has `put`, `get`, `list` and `delete`; there is no metadata-only update.
- **Stores.** The file and Vault stores share the subject document
  (`packages/control-plane/src/subject-document.ts`). `parseEntry` (`:74`) rebuilds the
  descriptor field by field, so a field it does not know is **dropped on read**; `withCredential`
  carries every other entry over as stored. The Kubernetes Secret store keeps each field in an
  annotation (`FIELDS`, `packages/control-plane/src/k8s-secret-store.ts:48`; `describe`, `:319`)
  and also ignores annotations it does not know. The sandbox profile with egress refuses the
  Kubernetes store (`packages/control-plane/src/main.ts:952`).
- **Labels.** A sandbox's labels are set at creation: at most 16, keys matching
  `^[a-z0-9][a-z0-9._-]{0,62}$`, values at most 256 bytes
  (`packages/control-plane/src/sandbox-handlers.ts:142`–`:144`, `parseLabels` `:416`). No route
  changes them: the only `PATCH` routes are `/v1/sessions/{id}` and `/v1/templates/{id}`
  (`packages/control-plane/src/routes.ts:280`, `:599`).
- **`project`.** `sbx up` labels the sandbox it creates `project = sha256(normalized origin URL +
worktree realpath)[:16]` (`repoId`, `packages/mocactl/src/sbx/push.ts:456`) and, when its bound
  sandbox is gone, reuses the user's newest ready sandbox with that label or creates one
  (`packages/mocactl/src/sbx/sync.ts:616`, `:626`). Each worktree and each clone is its own
  project.
- **Proxy cache.** `moca-egress` caches answers per `cpKey{sandbox, host}`
  (`remote-worker/internal/egress/cpcreds.go:62`), positive answers for the server's TTL (default
  60 s, at most 300 s) and `no_credential` for `NoneTTL` (default 60 s, `:53`).
- **Harness grants.** The MI1 sandbox grant carries the owner's whole set of `sandbox-egress`
  credential names (`packages/control-plane/src/grant-exchange.ts:84`–`:92`).
- **CLI.** `mocactl sbx credentials {list,add,presets,delete}`
  (`packages/mocactl/src/sbx/credentials.ts`). The `github` preset stores one `basic` credential
  for `github.com` and `api.github.com` (`packages/mocactl/src/sbx/presets.ts`).

### 1.2 Acceptance

1. An unscoped credential behaves exactly as today. Existing records need no migration.
2. A credential scoped to `project=P` is injected for a sandbox labelled `project=P` and answers
   `no_credential` (audit `egress_credential_none`) for the owner's other sandboxes.
3. **Read/write split.** With `github-read` unscoped and `github-write` scoped to project B, both
   on `github.com` and `api.github.com`, sandbox B is injected with `github-write` only and every
   other sandbox with `github-read` only.
4. **Survives replacement.** After project B's sandbox ends and `sbx up` in the same worktree
   creates a new one, the new sandbox gets `github-write` with no new grant.
5. After `revoke`, the sandbox stops getting the credential within the proxy's cache TTL, and the
   credential still appears in `credentials list`.
6. Two scoped credentials with the same selector for one destination are refused
   (`destination_conflict`). Two scoped credentials that both match one sandbox for one
   destination give that sandbox no token (`egress_credential_refused`, `destination_ambiguous`).
7. A control plane without this change never injects a scoped credential written by one with it
   (§3.2). A `mocactl` with this change never reports a scoped credential as stored when the
   control plane stored it unscoped (§4.4).
8. Rotating a scoped credential (`credentials add` with the same name) keeps its scope.
9. `moca-egress` is unchanged: two of one owner's sandboxes asking for the same host get
   different answers, shown end to end against the real lookup.

## 2. The model

**Selector.** A set of `key=value` pairs. It matches a sandbox when the sandbox has every pair
among its labels. Keys and values follow the label rules (§1.1). A selector has 1 to 16 pairs.
Its canonical form sorts the pairs by key; two selectors are the same when their canonical forms
are equal.

**Scope.** Absent (the credential is **unscoped**) or a list of 0 to 16 distinct selectors (the
credential is **scoped**). A scoped credential applies to a sandbox when any selector matches. A
scope of `[]` matches nothing: the credential is **dormant**, kept but used nowhere. Revoking the
last selector leaves a credential dormant, never unscoped. Scopes apply to `consumer:
sandbox-egress` only; the control plane refuses a scope on any other consumer.

**Precedence.** For one sandbox and one requested host, after dropping the scoped credentials that
do not apply: the longest matching path prefix decides first, as today; then, for each `(port,
pathPrefix)`, a scoped credential replaces the unscoped ones. Precedence works per destination, not
per host. A write token scoped to `github.com` alone leaves the read token in charge of
`api.github.com` in that sandbox.

**Ambiguity.** Two credentials at the same level (both scoped and applying, or both unscoped) for
one `(port, pathPrefix)` give the sandbox no token for that host, as `destination_ambiguous` does
today. A mistake never hands over the stronger token.

**Who sets labels.** The owner, with their own token, when the sandbox is created (`sbx up` sets
`project`; `sbx create --label k=v` sets any). The guest holds no control-plane token, and no route
relabels a running sandbox, so nothing inside a sandbox can move itself into a grant.

## 3. The control plane

### 3.1 API

`PUT /v1/credentials/{name}` accepts an optional `scope`:

```json
{
  "kind": "basic",
  "consumer": "sandbox-egress",
  "destination": { "hosts": ["github.com", "api.github.com"] },
  "scope": [{ "project": "3f9c0a1b2c3d4e5f" }],
  "secret": { "username": "x-access-token", "password": "…" }
}
```

- `scope` absent: the stored scope is **kept** if the credential exists, and the credential is
  unscoped if it is new. This keeps a rotation from an older client from widening a scoped token.
  The keep happens inside the store's write (§3.2), so a rotation cannot undo a revoke that lands
  at the same moment.
- `"scope": null`: unscoped. `"scope": [...]`: scoped (or dormant if `[]`).
- Invalid selectors are `400 invalid_request`, naming the rule broken, never a value.
- Scopes are accepted only on the profiles that serve sandboxes (`sandbox`, `combined`) and only
  with the file or Vault store (§3.2). Elsewhere a `scope` other than absent or `null` is
  `400 invalid_request`.

`PATCH /v1/credentials/{name}` (`updateCredentialScope`, new; `BOTH` profiles, `requiresEgress`,
like the other credential routes) changes the scope without the secret:

```json
{ "scope": [{ "project": "3f9c0a1b2c3d4e5f" }, { "role": "writer" }], "expect": null }
```

- `expect` is required. It is the scope the client read (`null` for unscoped), compared in canonical
  form. If it differs from the stored scope the answer is `409 scope_changed` and nothing is written,
  so two `grant`/`revoke` runs cannot silently undo each other.
- `404 credential_not_found` (an existing code) for a credential that does not exist, so a
  client can tell it from `404 not_found`, which is what a control plane without this route, or
  with egress off, answers. `mocactl` uses the difference as its probe (§4.4).
  `400 invalid_request` for a non-egress credential.
- Runs the same conflict check as `PUT` (§3.4). Answers `200` with the descriptor.
- The route is metadata-only by design, so #1408's description can join it later.

`GET /v1/credentials` returns each `sandbox-egress` descriptor with a `scope` key, always present
(`null` when unscoped). `mocactl` relies on the key being present (§4.4). `docs/api/openapi.yaml`
gains `scope` on `CredentialDescriptor` and the put body, the `PATCH` operation, and
`scope_changed`.

**Audit.** `putCredential` keeps `credential_written`. The `PATCH` writes `updateCredentialScope`
with decision `credential_scope_written`, the credential name and the new scope in canonical form.
Selectors are labels the owner chose, not secrets. Lookup audit lines are unchanged and name
credentials only.

### 3.2 Storage, and what an older reader sees

`CredentialDescriptor` gains `scope?: Selector[] | null` in memory. `CredentialStore` gains
`updateScope(subject, name, expect, scope)`, and `put` gains a mode that keeps the stored scope.
Both run as one read-modify-write under the store's existing per-subject serialization (the file
store's queue, Vault's check-and-set), and `updateScope` throws `scope_changed` on a mismatch.

**The Kubernetes Secret store refuses scopes** (`400 invalid_request`, "credential scopes need the
file or Vault credential store"). It has no per-subject serialization and no precondition: `put`
and `delete` are plain merge patches, kubectl cannot send a `resourceVersion` precondition, and
reads come from a 3-second cache (`k8s-secret-store.ts`). `expect` and the keep-on-rotation rule
could not be made safe there, and a lost revoke fails open. The sandbox profile already refuses
that store; only `combined` with it is affected. Its `put` keeps working for unscoped
credentials, and `list` reports `scope: null`.

Today's readers drop fields they do not know (§1.1), so adding a `scope` field next to
`destination.hosts` would turn every scoped credential into an unscoped one after a rollback. The
stored form is chosen so that **a reader without this change sees no destinations** for a scoped
credential:

- **File and Vault (subject document).** A scoped entry stores `descriptor.destination.hosts: []`
  and an entry-level `scoped: {hosts: [...], scope: [...]}` beside `descriptor` and `sealed`. An
  unscoped entry is stored exactly as today, with no `scoped` record. A new reader reads an entry
  with a `scoped` record and an empty `destination.hosts` as scoped, taking the hosts and scope
  from `scoped`, and an entry with no `scoped` record as unscoped. An old reader lists a scoped
  credential with no destinations, and its lookup never matches it.
- **Keeping the scope on rotation.** Today's `withCredential` builds the written entry afresh as
  `{descriptor, sealed}` and carries over only the other entries, so a plain `put` would drop the
  `scoped` record of the name it writes and leave the credential unscoped: exactly the rotation
  from an older client that §3.1's keep rule protects. In keep mode, `put` reads the stored entry
  for that name inside the same read-modify-write and writes the new entry in scoped form: the
  hosts from the request in `scoped.hosts`, the stored `scoped.scope`, and `destination.hosts: []`.
  If the stored entry is unscoped or absent, the new entry is unscoped.
- A `scoped` record that does not parse, or an entry carrying a `scoped` record and a non-empty
  `destination.hosts` (a shape this design never writes), makes the **credential** unreadable
  (skipped, as a bad row is today). Neither is ever read as unscoped. `delete` still removes it by
  name, and a new `put` replaces it.
- An old control plane that re-puts the same name writes an unscoped entry in today's form, which
  replaces the scoped one. That is the user's latest write and is honoured.

The API always shows the real hosts. The empty `hosts` is a storage detail.

### 3.3 Lookup

Step 3 of `POST /v1/egress/credential` changes as follows. Nothing else in the handler does.

1. For each of the owner's `sandbox-egress` credentials: skip it if it is scoped and none of its
   selectors match `rec.labels`. Mark each element it contributes `scoped` or not.
2. After sorting, for each `(port, pathPrefix)` that holds a scoped element, drop the unscoped
   elements with the same `(port, pathPrefix)`.
3. The ambiguity check runs on what is left, unchanged.

The cache in `moca-egress` is keyed on the sandbox, so two sandboxes of one owner already get
separate answers. A grant or revoke takes effect when the proxy's cached answer for that
`(sandbox, host)` expires: within the positive TTL (default 60 s) or `NoneTTL` (default 60 s).

### 3.4 Conflict rule

Checked on `PUT` and on `PATCH`, against the subject's other `sandbox-egress` credentials that
hold an identical destination entry (as today, after normalization):

| This one | The other | Refused (`409 destination_conflict`) when                                                  |
| -------- | --------- | ------------------------------------------------------------------------------------------ |
| unscoped | unscoped  | always (today's rule)                                                                      |
| scoped   | scoped    | they share a selector (canonical form), or a live sandbox of the owner matches one of each |
| scoped   | unscoped  | never: the scoped one takes precedence where it applies                                    |
| dormant  | any       | never                                                                                      |

The live-sandbox check catches overlaps that exist now (`role=writer` and `project=P` on the same
sandbox) and names that sandbox in the message. "Live" means any of the owner's sandbox records
that is not terminated, not only `ready` ones, so a sandbox still starting is counted. Scopes exist
only on profiles that serve sandboxes (§3.1), where the handler has the sandbox store. Overlaps that only a later sandbox would create
cannot be found at write time. The lookup then fails closed for that sandbox (§2, Ambiguity).

### 3.5 Harness sessions

The MI1 sandbox grant (`grant-exchange.ts:84`–`:92`) leaves out scoped credentials. A harness
session's sandbox has no labels a selector could match, so a scoped credential applies to none of
them, and the grant must not list it. Scoping the harness path properly is a follow-up (§10).

## 4. `mocactl sbx credentials`

### 4.1 Commands

```
mocactl sbx credentials add NAME (--host DEST ... [--kind K] | --preset ID) [TARGET]
mocactl sbx credentials grant  NAME [TARGET]     # add TARGET's selector to NAME's scope
mocactl sbx credentials revoke NAME [TARGET]     # remove it; the credential is kept
mocactl sbx credentials scope  NAME --all        # unscoped again
mocactl sbx credentials list [--json]            # adds a SCOPE column

TARGET is one of:
  --here               this worktree's project (the default for grant and revoke)
  --label k=v ...      one selector; repeat --label to require several labels
  --sandbox SANDBOX    that sandbox's project label (id or name, resolved when the command runs)
```

- **`add` without TARGET** is unscoped if NAME is new, and keeps NAME's scope if it exists (a
  rotation). `add` with TARGET stores NAME scoped to exactly that selector.
- **`grant`** reads the descriptor, adds the selector (no-op if present) and sends the `PATCH` with
  `expect` set to what it read. On `scope_changed` it reads again and retries once, then gives up
  with the message.
- **`grant` on an unscoped credential is refused.** The message says the credential already reaches
  every sandbox, and offers two ways on: store a second, scoped credential for the stronger token
  (it takes precedence where it applies), or `grant --only` to restrict this one. There is no
  implicit switch from unscoped to scoped, so no other sandbox loses a credential without the user
  saying so.
- **`grant --only`** turns an unscoped credential into one scoped to TARGET alone. It first lists
  the user's live sandboxes that would lose the credential and asks for confirmation on a terminal;
  without a terminal it needs `--yes`.
- **`revoke`** removes the selector TARGET resolves to. If the credential still applies to that
  target through another selector, it says which and changes nothing: scopes are allow-lists, with
  no deny entries. If the selector is not there, it says so and exits 0. Revoking the last selector
  leaves the credential dormant and says so, with a hint to `delete` it.
- **`revoke` on an unscoped credential is refused**, with a hint to `grant --only` the targets that
  should keep it.
- **`scope NAME --all`** sends `scope: null` (subject to the unscoped-vs-unscoped conflict).
- `--sandbox` here is a TARGET, accepted by `add`, `grant` and `revoke` only. It does **not**
  default to the bound sandbox the way it does for `TAKES_SANDBOX_FLAG` commands
  (`packages/mocactl/src/sbx/cli.ts`), so `credentials` gets its own handling rather than joining
  that set: `list`, `presets`, `delete` and an unscoped `add` keep working outside a bound
  repository, and the default TARGET stays `--here`.

### 4.2 Resolving TARGET

- `--here` computes `repoId` for the current worktree, the same value `sbx up` uses, and does not
  need a sandbox to exist yet. Outside a git worktree it is a usage error.
- **Older bindings.** `up` keeps using the sandbox in `.sbx/sandbox.json` whatever its label, and
  a binding written before the label hashed the worktree path carries an origin-only `project`
  (`push.ts`, `repoId`). When the worktree's bound sandbox is live and its `project` differs from
  `repoId`, `--here` still grants to `repoId` (never to the origin-only value, which every clone
  of the repository shares) and warns that the current sandbox will not get the credential until
  it is replaced, naming `sbx down` then `sbx up`.
- `--sandbox SANDBOX` resolves the sandbox and takes its `project` label. A sandbox without one
  (from `sbx create` without `--label project=…`) is a usage error that suggests `--label`. A grant
  is never stored as a sandbox id.
- `--label k=v` is checked against the label rules locally before any request.

### 4.3 Output

`credentials list` adds `SCOPE`: `all`, `none` (dormant), or the selectors, each as
`k=v[,k=v]`. A `project=<hash>` selector that matches the current worktree is shown as
`project=<hash> (this worktree)`. `--json` adds the `scope` field as the API returns it.

### 4.4 Older control planes

A control plane without this change ignores `scope` in a `PUT` body and stores the credential
unscoped, so `mocactl` proves support **before** any write that carries a scope:

- `mocactl` first lists the credentials, as every credentials command does. `404 not_found` there
  is egress being off, reported as today.
- If NAME exists, the listing must show a `scope` key on it.
- If NAME does not exist (including a user's first credential), `mocactl` sends the `PATCH` for
  NAME with `expect: null`. A control plane with this change answers `404 credential_not_found`
  and writes nothing; one without it answers `404 not_found`.
- Without that proof the command stops with "this control plane does not support credential
  scopes; nothing was stored" and sends no `PUT`.

After a scoped `add`, `mocactl` lists again. If the credential is not scoped as sent (the control
plane was rolled back in between), it deletes the credential it just wrote and fails. `grant`,
`revoke` and `scope` use the `PATCH` route, so on an older control plane they get `404 not_found`
and report the same unsupported message.

### 4.5 The motivating case, end to end

```
printf %s "$READ_PAT"  | mocactl sbx credentials add github-read --preset github
cd ~/src/app-writer                         # the worktree session B works in
printf %s "$WRITE_PAT" | mocactl sbx credentials add github-write --preset github --here
mocactl sbx credentials list
NAME          KIND   DESTINATIONS                SCOPE
github-read   basic  github.com, api.github.com  all
github-write  basic  github.com, api.github.com  project=3f9c0a1b2c3d4e5f (this worktree)
```

Session B runs `sbx up` in `~/src/app-writer` and pushes with the write token. Session A works in
another worktree (or clone), gets its own sandbox and project, and reaches GitHub with the read
token. Two sessions in the **same** worktree share one sandbox, so the how-to says to give each
role its own worktree.

## 5. `moca-egress`, the proto, the relay and the worker

No change. The proxy already asks per `(sandbox, host)` and caches per `(sandbox, host)`, and the
answer's shape (credentials with port, prefix and headers) is unchanged.

## 6. Decisions and alternatives

- **Scope by sandbox id** (the first proposal in #1411): a grant disappears with the sandbox, and
  `sbx up` creates a new one after 7 idle days. The user would find out when a push fails.
- **Scope by sandbox name:** names are unique only among live sandboxes, so a later, unrelated
  sandbox could inherit the grant.
- **Scope by labels (chosen):** what Kubernetes RBAC and NetworkPolicy, Vault roles and SPIFFE
  identities do: bind to attributes of a workload, not to one instance. The `project` label already
  exists, already follows the worktree, and cannot change on a running sandbox.
- **Scoped narrows unscoped** (the first grant restricts a default credential): every other
  sandbox loses it without warning. Refused unless `--only` is given.
- **A deny-list on unscoped credentials:** a second model beside the allow-list, and a missed deny
  fails open.
- **Default deny for every credential** (DAM's default): breaks every existing user. An opt-in
  setting is a follow-up.
- **The agent names the credential** (for example a placeholder that says `github-write`): the
  guest would choose, so a compromised agent in sandbox A would choose the write token.
- **Path prefixes only:** already supported; they cannot split one URL by intent.
- **A route to relabel sandboxes:** would let a grant move onto a running sandbox. Labels staying
  fixed at creation is part of what makes a label a safe target.
- **Store `scope` as a plain new field:** an older control plane would drop it on read and serve
  the credential to every sandbox after a rollback (§3.2).

## 7. Security

- **What it narrows.** Which of the owner's sandboxes can have a credential injected. It does not
  change what a sandbox can read: the token stays out of the guest, as today.
- **Who can widen a scope.** Only the owner's token, through `PUT` or `PATCH`, or by creating a
  sandbox whose labels match. The guest holds no control-plane token and cannot relabel itself.
- **Local agents.** Scoping holds only as far as the agent is held inside its sandbox. An agent that
  runs on the user's machine with a shell and the user's `mocactl` login can run `sbx exec --sandbox
B`, or create a sandbox with B's labels, whatever the scope targets. The protection is real for
  agents that reach a sandbox only through their own bound `sbx` MCP server or exec path. The
  how-to says so.
- **ADR-0046's phase-1 risk is unchanged.** A stolen host egress token can still ask for any live
  sandbox on that host, so it gets whatever that sandbox would get. Scoping neither widens nor
  narrows that. Phase 2 removes it.
- **Fail closed everywhere.** Ambiguity gives no token. A `scoped` record that does not parse
  hides the credential. A reader without this change sees no destinations for a scoped credential.
  `mocactl` refuses to write a scope a control plane cannot store. A rotation from an older client
  keeps the scope.
- **Delay.** A revoke is complete when the proxy's cached answer expires: 60 s by default, 300 s at
  most. The how-to says so; a token that must stop at once is deleted at the provider.

## 8. Rollout

One control-plane release and one `mocactl` release, in either order: an older `mocactl` sends no
scope (credentials stay unscoped, rotations keep scopes), and a newer `mocactl` refuses scoped
writes against an older control plane (§4.4). Nothing on the KVM hosts changes. Rolling the control
plane back hides scoped credentials (they match nothing) instead of widening them; the release
notes say so.

## 9. Testing

Tests wait on events, never the clock (`CLAUDE.md`, Tests and time). Each fix is mutation-checked.

**Control plane (vitest).**

- Selector and scope parsing: limits, label rules, canonical form, `[]`, refusal on a non-egress
  consumer.
- Lookup matrix with real handlers and an in-memory store: unscoped only; scoped match and miss;
  the read/write split (acceptance 3); per-destination precedence (`github.com` scoped,
  `api.github.com` not); two scoped matches → refused; prefix before precedence; dormant.
- Conflict table (§3.4), including the live-sandbox overlap, on both `PUT` and `PATCH`.
- `PUT` without `scope` keeps the stored scope; `null` clears it.
- `PATCH` with a stale `expect` → `scope_changed`, nothing written.
- Store round trips for file and Vault (its existing fake). `put` keeping the scope asserts on the
  **stored entry**, not only on what the API shows: after a keep-mode `put` with new hosts, the
  entry still carries its `scoped` record with the stored scope and the new hosts, and
  `destination.hosts` is `[]`. Also `updateScope` racing a rotation, and the Kubernetes store
  refusing a scope and listing `scope: null`.
- An entry with both a `scoped` record and a non-empty `destination.hosts` is skipped, not read as
  unscoped.
- **Older-reader test:** a document written by the new store, read through a frozen copy of
  today's `parseEntry` and step 3, yields no element for a scoped credential.
- Scope refused on the harness profile; `PATCH` on a missing name → `credential_not_found`.
- The live-sandbox overlap check counts a sandbox that is not yet `ready`.
- A corrupt `scoped` record hides the credential instead of exposing it unscoped.
- MI1 grant: scoped credentials are left out.
- Acceptance 9: two sandboxes of one owner with different `project` labels, one host, different
  answers.

**mocactl (vitest).** TARGET resolution (`--here` equals `repoId`; `--sandbox` takes the
`project` label; no label → usage error); `grant` on unscoped refused; `grant --only` confirmation
and `--yes`; `revoke` through another selector refused; last revoke → dormant; the `scope_changed`
retry; the older-control-plane probe for an existing and a first credential, and the
delete-after-mismatch path (§4.4); the older-binding warning for `--here`; `list` and an unscoped
`add` working outside a bound repository; `list` output and `--json`.

**Live (SBX0, `SBX_LIVE_SMOKE=1`).** Two worktrees, a read-only and a write fine-grained PAT:
`git push` fails from A's sandbox and succeeds from B's; `sbx down` in B, `sbx up` again, push
still succeeds; `revoke`, and after the TTL the push fails with the read token's 403.

## 10. Scope — explicitly not building

- Scoping the MI1 harness grant path beyond leaving scoped credentials out (§3.5). Follow-up issue.
- A per-user or per-deployment setting that makes new credentials start scoped (default deny).
  Follow-up issue.
- `sbx up --credential` and `sbx create --credential`: a grant to the project already carries over
  to every sandbox `up` creates, so a creation-time flag adds little. `create --label` plus `grant
--label` covers `create`.
- Editing scopes in the Credentials overlay. It keeps working and can show the scope once #1408
  adds columns there.
- Relabelling sandboxes.
- Selectors with set operators (`in`, `notin`, `exists`). Equality only.
- Any change to `moca-egress`, the proto, the relay or the worker.

## 11. Documents amended

- `docs/sandbox/how-to/egress-credentials.md`: scopes, the read/write walkthrough, one worktree
  per role, the local-agent caveat, the revoke delay.
- `docs/sandbox/reference/cli-sbx.md` and `mocactl sbx` usage text: the new commands and flags.
- `docs/api/openapi.yaml`: `scope`, the `PATCH` operation, `scope_changed`.
- ADR-0046: a pointer to ADR-0053 where it states one credential per destination.
- `docs/specs/README.md` and `docs/adrs/README.md`: this spec and ADR-0053.

## 12. Settled in review

1. **The live-sandbox overlap check stays** (§3.4). The simpler choice, refusing only identical
   selectors and leaving every overlap to the lookup, was rejected: the check fails at write time,
   where the user can fix it, instead of as a missing token in a sandbox later.
2. **`--sandbox` on a sandbox with no `project` label is a usage error** (§4.2) that suggests
   `--label`. A one-off grant by sandbox id was rejected: it would bring back the id-keyed storage
   and the silent loss on replacement that §6 rules out.

There are no open items.

---

_Assisted-By: Claude (Anthropic AI) <noreply@anthropic.com>_
