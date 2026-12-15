# Moca identity: review and proposals

- **Status:** For review. Nothing here is agreed work.
- **Date of review:** 2026-12-07
- **Tree:** `main` at `60acd81e`, the upstream `main` this branch is based on
- **Reviewers wanted:** the security owner, plus one reader for each of the control plane, the
  egress proxy and the documentation.
- **Companion note:** [`2026-12-14-security-gaps-triage.md`](2026-12-14-security-gaps-triage.md),
  a prioritized triage of the same tree at `7d7d941f`, a descendant of this note's tree. It owns
  four findings this review leaves out: a Redis writer can forge a login, the
  `/internal/turn-credentials` exchange, trust between multiple KVM hosts, and sandbox-delete
  semantics. Where the two notes describe the same risk, this document's wording is the fuller
  record.

## How to read this document

This is a **working note, not a reference page**. It is deliberately one document so that
reviewers see the whole position at once. It records more than it should keep: after review, its
parts move to the places moca already has for them, and this file is deleted or reduced to a
pointer. §5 lists the proposed split. Comment on the split as well as the findings.

Two claims need a reviewer's judgement, not only a correction:

1. **Gap A**: ADR-0010 is Accepted and the tree contains no SPIFFE code. Either the ADR status
   is wrong or the code is missing. A decision is needed, not an edit.
2. **§1.5**: moca has no per-task authorization. This is the one requirement that moca's own
   documents do not already bound, so it is the one finding with no prior art in the tree to
   check against.

Each statement about moca cites a file and line numbers. The reviewer read every cited
location. Statements in §3 come from external sources, and §3 states which of them were
verified and which were not.

Terminology in this document:

- **Subject**: the identifier of a human user, for example `github:12345`.
- **Sandbox token**: the signed capability that permits one `Exec` in one sandbox.
- **Grant**: the signed capability that a worker exchanges for a credential during one turn.
- **Credential**: a secret value that authorizes a request to an external service.

## 0. What moca already does correctly

The following items work today. They change which proposals are useful, so read them first.

- **Every capability is signed. No part of the system trusts an unsigned assertion.** Moca uses
  Ed25519 JWS for five token types. Each type has its own `typ`, and each verifier pins the `typ`
  it accepts, because `verifyJws`'s `typ` argument is not optional (`token.ts:25-32`,
  `sandbox-token.ts:11-13`, `grant.ts:24-41`). Therefore no token can pass as a token of a
  different type.

  **`aud` does not separate every pair.** `SANDBOX_GRANT_AUDIENCE` is deliberately the same
  string as `SANDBOX_TOKEN_AUDIENCE`, `moca-sandbox`, because both name one enforcement point
  (`grant.ts:26-34`). Only `typ` separates a sandbox grant from a sandbox token. That comment
  asks for this to be carried to whoever writes the Go verifier, so repeat it in any page that
  takes this text.

- **`makeSigner()` refuses a public key** (`token.ts:173-176`, `:189-201`). The refusal is a
  runtime check: `createPrivateKey` throws, and the error names the variable. The source states
  the intent precisely, and this review uses its wording: "the harness cannot mint" is "a
  property of this API rather than of its callers' discipline".
- **No token contains a credential** (`token.ts:22-24`). The control plane reads the credential
  from storage once per turn. The exchange runs on the control path only. It never reads a
  prompt or a model response (`exchange.ts:14-23`).
- **No credential enters a guest.** The sandbox receives the fixed string `moca-placeholder`.
  The `moca-egress` proxy on the host substitutes the real value
  (`build-snapshot.sh:927-942`). A KVM test confirms this. The test searches the guest
  environment, the guest files, and `/proc/*/mem` for the value
  (`TestGateCredentialNeverInGuest`).
- **The egress proxy reads the caller identity from the listening socket, not from a request
  header** (`egress/identity.go:7-21`). A guest cannot change its own identity. This is the
  defense against the spoofed-header problem that ADR-0010 describes.
- **A grant expires with its turn.** The control plane sets `exp = min(iat + TTL, turn_exp)`
  (`grant.ts:51-59`).
- **Refresh tokens follow OAuth 2.1.** The token is opaque (`mrt_` and 256 random bits). Redis
  holds only the SHA-256 hash. Each use rotates the token. A reuse revokes the whole family. A
  single Lua script performs the check, the rotation, and the audit write (ADR-0039,
  `refresh-store.ts`).
- **A reader of the credential namespace cannot list the users.** Each credential Secret name is
  `sha256(subject)[:16]`. The runtime Role omits the `list` verb (`k8s-secret-store.ts:30-33`,
  `control-plane.yaml:9-16`). Therefore every access is a `get` for one exact name.
- **Envelope encryption uses `subject|name` as the additional authenticated data**
  (`envelope.ts:67-69`). Therefore a person who can write Secrets still cannot move one user's
  ciphertext into a different user's row.
- **Tests confirm that each authentication check is necessary.** A mutation run removed or
  weakened 24 checks. Each change made at least one test fail. The run was repeated after the
  checks moved to new files (`docs/notes/sandbox-security-review.md` §1.1).
- **A named person owns security sign-off.** The sign-offs carry dates and conditions (§6.5 of
  the same document).

Moca also records its own unresolved risks with precision. Examples are ADR-0046's stolen
host-token risk and the five remaining risks in `remote-worker/internal/egress/doc.go`, which
states: "This is a strict regression against Z5 §5.2 and it is not mitigated." A proposal that
only repeats one of these records adds no value.

---

## 1. Findings against the five requirements

### 1.1 Requirement: every sandbox carries identity. Result: satisfied, with one exception

A sandbox token contains `sub`, `tenant`, `sbx`, `wrk` and `wsk`. It cannot outlive its sandbox
(`sandbox-token.ts:18-46`, `72-80`). The relay verifies tokens with public keys only. Therefore
a compromised relay can route a call but cannot create a token (`sandbox-auth.ts:22-27`).

**Gap A. ADR-0010 specifies SPIFFE identity. The tree contains no SPIFFE code.**
The command `grep -rniE 'spiffe|SPIRE' packages/ remote-worker/ deploy/ harness/` returns two
results, and both are comments: `packages/control-plane/src/exchange.ts:220`, quoted below, and
`remote-worker/DESIGN.md:242`. No implementation exists.
The ADR status is still Accepted. The tree records the cost of the absence
(`exchange.ts:220-224`): "until then this hop's weakness is that any code in the harness pod can
call the exchange." The Ed25519 token chain supplies most of what ADR-0010 wanted. However, the
ADR and the code disagree. A new reader will believe a control exists when it does not.

**Gap B. The worker bearer token has a default value.**
`remote-worker/internal/session/token.go:35-37`: if `SANDBOX_TOKEN` is unset, the worker uses
the string `dev-token`. The risk is limited, because the relay refuses a token that it does not
hold. However, this is the only credential in the tree that has a default instead of a refusal.

### 1.2 Requirement: store secrets in Vault or an equivalent service. Result: code exists, no deployment

`vault-store.ts` is a complete implementation. It uses KV v2 and check-and-set. It reads the
token on each request, so Vault Agent can replace the token file without a restart
(`vault-store.ts:30`). A deployment component exists
(`deploy/k8s/overlays/ocp-sbx/egress-credentials-vault`). Issue #823 tracks the Vault
deployment.

**Gap C. The Vault store accepts only a static token.**
`vaultTokenSource` (`vault-store.ts:245-264`) reads `VAULT_TOKEN` or `VAULT_TOKEN_FILE`. It
supports no other method. Therefore the control plane needs a long-lived Vault token, or an
external Vault Agent that refreshes the file. This reverses the rule that moca applies to users.
The platform identity becomes the weakest credential in the chain. The static token also keeps
envelope encryption responsible for work that Vault Transit can do.

**Gap D. The deployment directory contains no External Secrets Operator, no sealed-secrets and
no SOPS.** `deploy/k8s/setup.sh:934-1110` creates plain `kind: Secret` objects with
`openssl rand`. The script is careful: it preserves existing values on re-apply, and it detects
a half-written key pair. However, the signing key and the key-encryption key stay in etcd in
plain text. No external key management service protects them.

### 1.3 Requirement: associate each session with an authorized user. Result: satisfied

The control plane stores ownership in one Redis sorted set per owner. The key contains
`sha256(subject)` (`ownership.ts:164`). The harness cannot claim ownership of a session, because
the allowed field list excludes `owner` (`ownership.ts:394-396`).

The session store has no `list()` method. A store that uses the session id as its only key could
offer no listing except an all-tenant listing (`session-backend/src/backend.ts:20-22`).

Each route answers 404 for a session that another user owns. The code states the reason: a 403
reply confirms that the id exists (`handlers.ts:470-473`). An `admin` role does not bypass this
rule.

The audit log records the subject and the session id for each decision. The control plane also
writes each record to stdout, so an incident response does not need Redis access (ADR-0044). A
field whitelist and three tests control the content.

**Gap E. De-enrollment leaves the refresh family in place.** The function `revokeAllFor` exists
(`refresh-redis.ts:293`). Only one caller uses it, and that caller passes the caller's own
subject (`handlers.ts:1135`). The unenroll handler does not call the refresh store
(`member-handlers.ts`).

**What de-enrollment does stop.** With a members store, the control plane re-reads enrollment on
every request and discards any `enrolled` claim the token carries (`server.ts:252-260`).
`requireEnrolledPrincipal` then refuses the sandbox routes (`handler-util.ts:106-115`). So the
removed user's token still verifies, but it opens nothing that enrollment gates.

**What it does not stop.** The refresh family stays in Redis. The control plane refuses it at the
next refresh attempt (`handlers.ts:1109-1118`), not at unenroll, so an operator has no immediate
revocation. ADR-0039 lists "an operator revocation surface" as absent work. This gap is the
smallest part of that work.

### 1.4 Requirement: validate user identity. Result: satisfied

Two identity providers use one interface (`identity.ts:37-73`).

Moca treats GitHub as an OAuth 2.0 provider, not an OIDC provider. This is correct: GitHub
issues no `id_token`. The requested scope is `read:user` only. Moca discards the GitHub access
token after it reads the user record (`identity.ts:449-451`). OAuth authenticates API calls. The
stored credential authorizes egress. The two are separate.

The subject is the numeric GitHub id, never the login name (`identity.ts:442-444`). Therefore a
renamed or deleted account cannot take over another subject.

The OIDC provider verifies the algorithm before it selects a key. It compares the issuer by
exact match. It checks `aud` and `azp`. It verifies the signature before it trusts any claim
(`oidc.ts:598-648`).

The OIDC login also binds the browser to the terminal (`oidc.ts:33-40`). This closes a known
attack. Without the binding, an attacker starts a login, sends the authorize URL to a user with
an active SSO session, and receives a verified login as that user. Moca requires two values: a
confirmation code that appears only in the terminal, and a confirmation token that appears only
in the provider redirect. The attacker never sees the second value.

**Gap F. Login is open on the `harness` and `combined` profiles.** `isEnrolled` returns `true`
for every profile except `sandbox` (`sandbox-config.ts:329`, with the doc comment at `:320-321`).
Both profiles are affected, not `harness` alone.

The effect is narrower than the code first suggests. On the `combined` profile, each sandbox
route calls `isEnrolledForSandbox`, which does apply the allowed-subject list
(`sandbox-config.ts:351-359`, `handler-util.ts:106-115`). The `harness` profile mounts no
sandbox routes. Therefore the gap permits token issue, not sandbox access. An internet-facing
deployment of either profile still needs an allowed-subject list.

**Gap G. The control plane does not validate the format of `SH_ADMIN_SUBJECTS`.** The code
records this in the `isEnrolledForSandbox` doc comment (`sandbox-config.ts:341`): the variable
"is not format-checked at all". A typing error grants no role. The failure is safe but silent.

### 1.5 Requirement: grant tool access only when authorized, and only as much as the task needs. Result: not satisfied

This requirement is the largest gap. It is also the only one of the five that moca's own
documents do not already bound.

**Gap H. Authorization applies to a sandbox, never to a task.** The MCP tool set is fixed, but it
is not one list. `sandbox-client/src/tools.ts:757-758` returns nine tools, and at lease level 2 it
appends the process tools:

```
const nine = [bash, read, write, edit, grep, find, ls, sandboxInfo, reset];
return level2 ? [...nine, ...processTools(ws)] : nine;
```

So a level-2 sandbox has 13 tools: the nine, plus `process_start`, `process_list`, `process_logs`
and `process_stop`. No mechanism issues a sandbox that can read but not write, or that can reach
one host but not another. A holder of an exec token holds every tool its lease level offers.

**A scope design must cover the process tools.** A design built from the list of nine would leave
process control unclassified, so a token labelled read-only could still start and stop processes.
Proposal 7 therefore names the process tools explicitly.

**Gap I. The token has a scope field, but moca uses one value.** `SandboxTokenClaims.scope` is a
`string[]`, and the relay verifies it (`sandbox-token.ts:29`, `166-167`). The only value that
moca creates is `SANDBOX_SCOPE_EXEC = 'exec'`. The command
`grep -rn 'SANDBOX_SCOPE' packages/` returns 6 results in 3 files:
`control-plane/src/sandbox-token.ts` (3), `control-plane/src/index.ts` (1) and
`sandbox-relay/test/helpers/sandbox-relay.ts` (2).

This result is favorable. Narrower scopes are an addition to a verified field. They do not
require a new design.

**Gap J. The IBAC component is a fixed deny list, and it permits an action when it has no
rules.** `packages/ibac-stub/src/decide.ts:1-4` states: "A real judge would call an LLM." The
file contains 38 lines. It compares substrings and applies no normalization. The server requires
no authentication on `POST /v1/chat/completions` (`server.ts:66-91`). When the operator sets no
rules, the component permits every action (`main.ts:17-31`).

The package declares `version: 0.0.0`, so its status is clear. However, it is the only
tool-level authorization point in the tree. Therefore moca today has no working enforcement
point for this requirement.

**Gap K. The egress proxy accepts `MOCA_EGRESS_ALLOW=*`** (`egress/config.go:73-74`). ADR-0050
proposes that the proxy must refuse this value when `MOCA_TENANCY=multi`. That ADR's status is
Proposed, so the rule is not yet agreed. The refusal does not
exist, because the proxy refuses `multi` itself today (`config.go:60-62`). The current state is
consistent. However, the order of work matters: the change that enables `multi` must also add
the refusal of `*`.

### 1.6 One defect that the code already reports

`exchange.ts:476-478` contains this comment:

```
// shortcut: under MOCA_TENANCY=multi this still returns a real key, which MI1 §6.6 forbids --
// pre-existing, since this path never held a tenancy gate, and #388 lifts only the async one.
```

The interactive exchange applies no tenancy check. Under `MOCA_TENANCY=multi`, it returns a real
provider key where MI1 §6.6 requires a placeholder. No user can reach this path today, because
`multi` is not available. Close this defect before `multi` ships.

### 1.7 Transport

The relay binds both gRPC servers with `ServerCredentials.createInsecure()`
(`sandbox-relay/src/main.ts:609-615`). Therefore bearer tokens cross the network in plain text
unless a sidecar terminates TLS. The documented deployment does use a sidecar
(`control-listener.ts:25`, two ghostunnel sidecars, and a NetworkPolicy that permits ingress
from the router namespace only).

The Go worker uses one-way TLS. `RELAY_TLS` defaults to off, and the worker presents no client
certificate (`session/tls.go`). Issue #441 tracks client certificates at the ghostunnel sidecar.

---

## 2. Proposals

The four groups run in order. Each item is one action.

### Group 1: complete decisions that moca has already made

1. Remove the `dev-token` default from `session/token.go:35-37`. Make the worker refuse to start
   when `SANDBOX_TOKEN` is unset. (Gap B)
2. Add a tenancy check to the interactive exchange at `exchange.ts:476-478`. Copy the grant
   branch from `turn-exchange.ts`. Complete this item before `multi` ships. (§1.6)
3. Call `revokeAllFor` from the unenroll handler and from the admin-revoke handler. (Gap E)
4. Add the route `DELETE /v1/subjects/{subject}/sessions` for an operator. This route gives the
   operator revocation surface that ADR-0039 lists as absent. (Gap E)
5. Validate `SH_ADMIN_SUBJECTS` against `SUBJECT_RE` at start-up. Refuse to start on a bad
   value. Use the method that `tenancy.ts` applies to near-miss variable names. (Gap G)
6. Write a new ADR that records the Ed25519 token chain as the identity design moca built, and
   lists SPIFFE as possible later work. Then mark ADR-0010 "Superseded by ADR-NNNN", naming that
   new ADR, and add a Revisions section to it. Do not set ADR-0010 back to Proposed: the
   lifecycle runs Proposed to Accepted to Superseded or Deprecated
   (`docs/adrs/0050-multi-tenant-egress-in-moca-egress-first.md:3`,
   `docs/CONTRIBUTING-DOCS.md:76-79`). (Gap A)

### Group 2: limit access to what each task needs

This group closes the requirement in §1.5. Each item adds to a field that the relay already
verifies.

7. Define the scope values `exec:read`, `exec:write` and `exec:process`. Assign every tool of
   both lists to one of them, so that no tool is unclassified: `read`, `grep`, `find`, `ls` and
   `sandbox_info` to `exec:read`; `write`, `edit`, `bash` and `reset` to `exec:write`; and
   `process_start`, `process_list`, `process_logs` and `process_stop` to `exec:process`. A design
   that omits the process tools would let a read-only token start a process. (Gaps H, I)
8. Enforce the new scope values in the relay, next to the existing `wrk` and `wsk` checks.
9. Enforce the new scope values in the MCP server. Build the tool list from the scope.
   `mcp-server.ts:595` already builds the tool list per mode, so the code has a place to accept
   this change.
10. Define the scope value `egress:<host>`. Limit a token to a subset of the destinations that
    the owner holds credentials for. A task that needs GitHub then cannot spend an internal API
    credential.
11. Add the new scope values to the mutation test set that already covers the token checks.
12. Add a `--scope` option to `mocactl sbx create`. This option lets a user issue a token that
    is weaker than the user's own authority.
13. Decide the future of `packages/ibac-stub`. Either move it to `experiments/`, or add bearer
    authentication and change the no-rules result from permit to deny. Do not leave an
    unauthenticated component that permits every action in a deployable path. (Gap J)
14. Write a separate ADR for a real policy component. Require per-tool and per-destination
    decisions, evaluation against the task scope, and an audit record that names the subject.
    The present component cannot produce such a record, because it receives no subject.

### Group 3: secrets and platform identity

15. Add Kubernetes or JWT authentication to `vault-store.ts`. Exchange the pod's projected
    ServiceAccount token for a short-lived Vault token. This removes the long-lived Vault token.
    (Gaps C, D)
16. Move the key-encryption key to Vault Transit after item 15 works. This removes the plain-text
    key from etcd.
17. Build the `token-exchange` resolver (RFC 8693). Use the resolver interface that
    `2026-10-26-sbx-egress-credentials-design.md` §4.2 defines. The resolver replaces a stored
    static PAT with a short-lived token that names one audience. This change affects neither the
    lookup protocol nor `moca-egress`.
18. Complete ADR-0046 phase 2, as ADR-0050 proposes. That ADR's status is Proposed, so agree it
    first. This closes the recorded risk that one
    stolen host egress token releases the `sandbox-egress` credentials of every owner who has a
    live sandbox on that host. This is the largest recorded confidentiality risk that is still
    open. cortex#2042's D10 risk finding agrees (ADR-0050 line 108). Note that ADR-0050 rejects
    that issue's D1, which proposes the opposite build order.
19. Add client certificates at the ghostunnel sidecar (#441).
20. Change the Go worker default to `RELAY_TLS=true` after item 19 works. (§1.7)

### Group 4: make the security position readable

21. Write `docs/reference/threat-model.md`. The content exists already, but it is distributed
    across MI1 §8.1, `egress/doc.go`, `sandbox-security-review.md` and about 20 ADR sections
    titled "Negative / accepted cost". Record the trust boundaries, the four most valuable
    secrets (signing key, key-encryption key, exchange token, per-host egress token) and a
    pointer to the limit on each. This item gives the largest result for the time it needs,
    because an external reviewer has no single entry point today.
22. Add an allowed-subject list option to login on the `harness` and `combined` profiles. (Gap F)
23. State in the documentation that login is open on the `harness` and `combined` profiles, and
    that on `combined` the sandbox routes still apply the allowed-subject list. (Gap F)
24. Change the default of `SH_REQUIRE_AUTH` to `true`. Add an explicit option to turn it off.
    This item has a lower priority than its position suggests: `deploy/k8s` and `deploy/vm`
    already set `true`, and `MOCA_TENANCY=multi` refuses to start without it
    (`server-process.ts:70-71`). Only the Compose deployment defaults to `false`, and its
    documentation labels it a trial. However, an unreviewed deployment inherits the default.

---

## 3. How other platforms solve the same problems

This section comes from vendor documentation and published specifications. Two statements were
verified directly against the primary sources: the E2B subject format and the
Anthropic guidance against personal access tokens. Both appear below as quotations.

The main result: **the field has reached the same architecture that moca uses.** NVIDIA
OpenShell, E2B, Daytona, Fly Sprites, Claude Code cloud and OpenAI Codex each use this pattern:

> The sandbox holds a placeholder value. A proxy outside the isolation perimeter substitutes the
> real credential. The proxy checks an allowed-destination list and blocks a request when a
> check gives no answer.

Moca implements this pattern as `moca-egress` and `moca-placeholder`. §3.3 lists two points
where moca goes further than the other platforms.

**Limits of this section.** The following figures are **not published** by their vendors, so
this document does not state them: the E2B envd token lifetime, the E2B JWT-SVID lifetime, the
Daytona default API key lifetime, the Daytona audit retention period, and the 1Password biometric
session lifetime. Treat each as unknown, not as short. This matters, because a short lifetime was
part of the reason those designs appeared strong. Details of Tailscale tailnet lock come from
third-party pages only, because `tailscale.com` did not answer when this review was written;
therefore this document omits them. The E2B engineering articles about Firecracker were not retrieved, so this
section uses E2B product documentation only.

### 3.1 The closest comparable system: NVIDIA OpenShell

The relevant OpenShell project is [ai-openshell/openshell](https://github.com/ai-openshell/openshell),
with documentation at [docs.nvidia.com/openshell](https://docs.nvidia.com/openshell/about/architecture).
The domain `openshell.dev` answered 403 when this review was written, so this document makes no
statement about it, and this section describes only the NVIDIA project named above.

OpenShell uses three trust levels. They correspond to moca's three levels:

| OpenShell  | Holds credentials                          | Moca equivalent |
| ---------- | ------------------------------------------ | --------------- |
| Gateway    | Yes                                        | Control plane   |
| Supervisor | No. Applies policy and inserts credentials | `moca-egress`   |
| Sandbox    | No. "never makes policy decisions"         | Guest           |

OpenShell is the only system in this survey that ships RFC 8693 token exchange with SPIFFE
JWT-SVIDs as the OAuth client assertion. OpenShell has built and runs what moca's Z1 and M13
specify. Two features apply to moca directly:

- **A `token_grant` credential never enters the sandbox environment.** The supervisor reads a
  JWT-SVID from the Workload API and performs the exchange for each request. This is the function
  that moca's `token-exchange` resolver would perform (proposal 17).
- **The gateway runs a formal verification step on each policy change.** The step reports new
  credentialed reach, new HTTP methods, and new access to cloud metadata endpoints. Any report
  stops automatic approval, and "changes wait for human review". No other surveyed platform
  verifies a policy change before a human reviews it.

OpenShell names the acting sandbox in the `azp` claim, not in RFC 8693's `act` claim. Moca should
make this choice deliberately. See §3.4.

### 3.2 What each platform does

| Platform          | Credential delivery                                                  | Does the sandbox hold a long-lived credential?                         | Records the human                            |
| ----------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------- |
| OpenShell         | Placeholder, supervisor inserts, RFC 8693                            | No                                                                     | No. Records process and binary only          |
| E2B               | Placeholder, egress proxy inserts. SPIFFE JWT-SVID per execution     | No                                                                     | No. Records API key and project              |
| Daytona           | `dtn_secret_*` placeholder. Also rewrites the value out of responses | **Yes, for git.** `dangerously_authenticate` writes a real PAT to disk | Yes. Best in survey: `actorId`, `actorEmail` |
| Coder             | `CODER_AGENT_TOKEN` passes to every child process                    | **Yes.** 7-day default, and Coder cannot revoke it                     | Yes. `UserID`                                |
| Codespaces        | Brokered git and GPG helpers. No key in the container                | No                                                                     | Yes                                          |
| Gitpod, DevPod    | Brokered helper. Accepts `get` only                                  | No                                                                     | Partly                                       |
| Fly Sprites       | Connectors. "The token itself is never returned by the API"          | No                                                                     | No                                           |
| Claude Code cloud | Placeholder `proxy-injected`. Token stays outside the VM             | No                                                                     | Not applicable                               |
| Codex cloud       | Placeholder and proxy. Two phases: secrets exist only in setup       | No                                                                     | Not applicable                               |

**E2B has the most useful least-privilege design.** The issuer is `https://id.e2b.dev`. The
algorithm is ES256. The subject is
`spiffe://id.e2b.dev/<project-id>/<sandbox-id>/<execution-id>`, which means one token per
sandbox execution. A fork receives a new execution id. The sandbox network configuration refers
to a token by the placeholder `${e2b.identity.tokens.<name>}`, and issue happens outside the
sandbox.

E2B also documents a failure that moca must avoid in proposal 17: AWS credentials from an
exchange "remain valid after the E2B workload identity token expires or the sandbox ends". The
lifetime of an exchanged credential is a separate control from the lifetime of the identity
token. Set both.

**Coder shows the cost of the opposite choice.** `CODER_AGENT_TOKEN` passes to every process that
the agent starts. The default `api_key_scope` is `all`, which permits a holder to read the
owner's git SSH private key. Coder states that it cannot revoke the token when the workspace
stops, and the default lifetime is 7 days. Therefore a stopped workspace leaves a usable
credential for a week.

Coder then changed the design. Coder Agents now run the agent loop in the control plane, so "LLM
provider credentials never enter the workspace". Coder also publishes the clearest argument for
moca's egress-first approach: process-level restrictions "are evadable through aliases, scripts,
or substitute tools", and network controls "operate below the process layer".

**On the lifetime of a credential that an agent can read**, Anthropic's guidance in
`claude-code-action/docs/security.md` states, word for word:

> "**Do not use a personal access token** — a static token does not rotate between runs and
> could be partially or fully recovered over time via prompt injection. Restricting allowed
> tools ... reduces the rate of recovery but may not eliminate the risk."

This statement concerns the lifetime and reach of a credential, not trust in the agent. It
supports moca's rule that no credential enters a guest (§0), and it argues against any later
proposal to place a long-lived token inside a sandbox.

### 3.3 Where moca goes further than the surveyed platforms

Items 1 and 2 are **built**. Items 3 and 4 are **designs that moca has not built**, listed
because the survey found no equivalent design elsewhere. Do not read them as controls that are
running. §4 recommends against building item 3 as written.

Built:

1. **The egress credential lifetime is 60 seconds by default**, limited to the range 5 to 300
   (`egress-config.ts:19`). No surveyed platform publishes a shorter figure.
2. **Mutation tests confirm the authentication checks, and a named owner signs off releases**
   (`docs/notes/sandbox-security-review.md` §1.1, §6.5). No surveyed platform documents an
   equivalent practice.

Designed, not built:

3. **The identity contains the user.** ADR-0010 specifies `.../user/alice/session/<id>`. E2B's
   subject contains project, sandbox and execution, but no user. OpenShell derives sandbox
   identity from a Kubernetes object UID, with no user component. So the design is the only one in
   the survey in which the human appears inside the workload identity. **No code implements it**
   (Gap A), and §4 recommends against building it as SPIFFE.
4. **An orchestrator owns the binding store, and the harness cannot write to it** (Z1 §6). No
   surveyed system has an equivalent design. **This appears only in `docs/specs/`.**

### 3.4 Standards: what to rely on, and what to avoid citing

Rely on these: RFC 8693; RFC 8707, 9728 and 8414; `draft-ietf-oauth-identity-chaining-17`;
ID-JAG (adopted by the working group); `draft-ietf-oauth-spiffe-client-auth-03`;
`draft-ietf-wimse-aims-01`; and the MCP authorization specification, revision `2026-07-28`.

`draft-ietf-wimse-aims-01` (November 2026) is the most useful single document, because it adds no
new protocol. It profiles existing specifications, on the stated grounds that agent
authentication is being reinvented "unaware of applicable prior art". Its positions: an agent is
a workload; the workload identifier may be a SPIFFE ID; a static API key is an anti-pattern; and
one rule that moca already satisfies by construction: "The LLM MUST NOT have access to an
agent's credentials."

RFC 8693 sets two constraints on moca's design:

1. **A consumer must ignore the delegation history.** It must use only the top-level claims and
   the current actor. A nested `act` claim is informational. Therefore moca must not make a
   policy decision on the basis that a chain passed through the supervisor.
2. **`exp`, `nbf` and `aud` "are not meaningful when used within an `act` claim".** Therefore no
   per-hop expiry exists. A delegation hop cannot carry its own lifetime.

The MCP specification revision is `2026-07-28`. Dynamic Client Registration is deprecated in
favor of Client ID Metadata Documents. A client must confirm PKCE support before it proceeds. A
client must validate the RFC 9207 `iss` value before it redeems a code. The token passthrough
rule applies to moca: "MCP servers MUST NOT accept or transit any other tokens ... MUST NOT pass
through the token it received from the MCP client."

The MCP elicitation rules for URLs supply a specification for an approval interface. The client
must not fetch the URL in advance. The client must not open the URL without consent. The client
must show the complete URL. The client must open the URL so that the model cannot read it. The
client should warn about Punycode. The specification also records an attack: one user starts an
elicitation, and a second user completes it, so the token binds to the first user. The server
must confirm that the user who starts an elicitation is the user who completes it.

Do not cite these. The reviewer checked each one:

| Source                                    | Problem                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `draft-oauth-ai-agents-on-behalf-of-user` | Expired. Consent is `MAY`, not `MUST`                                                                        |
| `draft-sharif-openid-agent-identity`      | Individual submission                                                                                        |
| OpenID AAuth working group                | **No published specification.** Charter only                                                                 |
| A2A agent cards                           | Capability manifests, not identity credentials. A2A defines no delegation                                    |
| Google BeyondProd                         | Contains no "multi-party authorization" and no "zero-touch prod". It describes Binary Authorization for Borg |
| Netflix BLESS                             | Archived. Contains no human approval step                                                                    |

### 3.5 SPIFFE with Firecracker: fewer options than ADR-0010 implies

If moca implements ADR-0010 as written, node attestation limits the choices. The deciding factor
is trust on first use, not the lifetime of the VM. The plugins `aws_iid`, `gcp_iit` and
`azure_msi` each state: "For any given node, attestation may occur only once."

| Attestor     | Result with Firecracker                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `join_token` | Suitable. One token per VM. Default lifetime 600 seconds. Supply through `join_token_file`                                                                               |
| `x509pop`    | Suitable, and the better choice. It emits selectors, and its `mode = "spiffe"` setting exchanges a host SVID for a node SVID. The official nested-SPIRE tutorial uses it |
| `sshpop`     | Works, but emits no selectors                                                                                                                                            |
| `k8s_psat`   | Only when the microVM is a pod, as with Kata                                                                                                                             |
| `tpm_devid`  | **Not possible.** Firecracker has no virtual TPM, and the plugin needs a manufacturer endorsement certificate                                                            |

Three further points:

- **Use the SPIFFE Broker API, not the Delegated Identity API.** The Delegated Identity
  documentation states that it "explicitly and by-design grants the authorized delegate workload
  the ability to impersonate any of the other workloads it can obtain SVIDs for". The Broker API
  has the agent's own attestor produce the selectors, which makes it "safe to expose across the
  network (over mTLS)". Both APIs are experimental, so pin a release tag.
- **Use SPIFFE Filesystem Delivery when the guest cannot reach a Unix socket.** It is the
  supported method for that case.
- **Measure start-up time before committing.** The SPIRE agent sync interval is 5 seconds, with a
  1.5 multiplier and a ceiling of 8 minutes. SPIRE's documentation warns that the agent "can wait
  up to 4 minutes between retries". No minimum SVID lifetime is documented. The JWT cache has a
  fixed limit of 1000 entries. Start a workload on agent readiness, not on agent liveness.

These constraints raise the cost of ADR-0010 above what the ADR states. They support proposal 6.

### 3.6 Vault: HashiCorp advises against AppRole for this case

HashiCorp describes a platform authentication method as a "trusted third-party authenticator",
and AppRole as a "trusted broker" in which "the burden of security is on the configurator rather
than a trusted third party". HashiCorp's conclusion: when a platform method exists, "the best
practice is to use that instead of AppRole". Therefore proposal 15 specifies Kubernetes or JWT
authentication, not AppRole and not a static token.

Two settings cause frequent errors. `role_type` defaults to `oidc`, so set `jwt` explicitly. A
claim that appears in `claim_mappings` but not in the JWT causes the login to fail.

Three further findings:

- **HashiCorp publishes no GitHub secrets engine.** The path `/vault/docs/secrets/github`
  returns 404, and `hashicorp/vault-plugin-secrets-github` does not exist. The GitHub _auth_
  method is a different component. The available option is the community plugin
  [martinbaillie/vault-plugin-secrets-github](https://github.com/martinbaillie/vault-plugin-secrets-github).
  Its `required_parameters` and `allowed_parameters` settings restrict a token to one repository.
  Use `repository_ids`, because repository names change. GitHub installation tokens last exactly
  one hour, and that period is not configurable.
- **Vault cannot record the human.** With Vault Agent, the Vault Injector or the Vault Secrets
  Operator, Vault authenticates the workload. The person who started the work is invisible to
  Vault. Moca already records the subject in its own audit log, so moca must keep that record.
  The community plugin returns a `hashed_token` field that matches the `hashed_token` field in
  GitHub's enterprise audit log. This field joins the two logs without writing a token to either.
- **Neither the External Secrets Operator nor the Secrets Store CSI Driver fits a standalone
  microVM.** Both run in the Kubernetes control plane, and neither has an entry point outside a
  pod. To read an ESO-created Secret, a microVM needs a kubeconfig with more authority than the
  Secret itself, which reverses the protection. ESO has no mount-only mode, so the value stays in
  etcd, and a pod that reads it produces no audit record. ESO does not support SPIFFE
  ([#6235](https://github.com/external-secrets/external-secrets/issues/6235)). Neither component
  attests a workload. This supports proposal 15: use Vault with workload identity.

### 3.7 Human approval: what the research says, and what moca has

Moca's only human-approval feature is the human gate of
[ADR-0016](../adrs/0016-human-gate.md): a `request_approval` tool ends the turn, the session parks
in durable state, and an external caller resumes it with a `decisionRef` file. The gate controls
**whether a session continues**. It does not approve an individual tool call or an outbound
request, and this review does not propose that it should. The research below is recorded for
whoever later designs an approval step for the per-task authorization of §1.5.

Approval mechanisms divide into three levels by what the approval applies to:

| Level | The approval applies to      | Replay window                          |
| ----- | ---------------------------- | -------------------------------------- |
| 1     | A channel                    | The session                            |
| 2     | A credential with a lifetime | Until expiry, for any holder           |
| 3     | **The operation**            | None. The signature covers the payload |

Only level 3 stops a compromised agent from reusing an approval for a different action. Two
methods reach level 3: a third-party macaroon caveat that refers to an approval service, as
Fly.io uses; or a signature over the payload hash from a YubiKey with `touch-policy=on`.

Do not model an approval step on AWS MFA. AWS states that the temporary credentials from
`AssumeRole` "do not include MFA information", and that "no further MFA checks are made". Those
credentials replay for their whole lifetime.

**What the reviewer sees is the common weak point.** Of the surveyed mechanisms, only Vault
Control Groups and gitsign show the request itself. An approval interface that cannot show the
request body reduces the reviewer to a liveness check. The MCP elicitation rules in §3.4 are a
specification for avoiding that.

**One structural point from Google.** Binary Authorization for Borg does not require a human to
approve a production action. It requires a second engineer to approve _code_, binds that approval
to the artifact, and derives the runtime identity from the deployed code. Google states: "Direct
human intervention to our infrastructure should be by exception, not routine." Per-action
approval produces unexamined approvals. GitHub's OIDC design makes the same point in the
difference between `job_workflow_ref` and `workflow_ref`: trust the reviewed harness at a pinned
version, not the caller that invoked it.

For moca this argues against a design that asks a human to approve each tool call. It argues for
approving a policy, and for pinning the version of the component that the policy governs.

### 3.8 Anti-patterns that moca avoids, and two to confirm

Moca avoids these: a long-lived credential inside the sandbox; environment variables as a secret
store; a policy decision inside the untrusted perimeter; secrets written to shared storage;
`aud` used as a tenancy control; and identity anchored to a mutable name, because moca uses the
numeric GitHub id.

Confirm these two against the tree:

1. **Placeholder coverage.** Daytona and E2B substitute values in HTTPS request headers only. They
   do not cover request bodies, query parameters or plain HTTP. Daytona also rewrites the value
   out of a response, so an upstream service that echoes the value returns the placeholder. E2B
   does not do this. Moca's `sandbox-security-review.md` §2.1 already records the response-echo
   case and the `Set-Cookie` case as accepted risks, so this is a confirmation and not a new
   finding. Daytona's response rewriting is a low-cost addition that would close the echo case.
2. **Permissive defaults.** The surveyed platforms contain many: Fly Sprites treats
   `{"rules": []}` as unrestricted; the Fly token `--expiry` default is 20 years; Coder's
   `CODER_MAX_TOKEN_LIFETIME` default is about 100 years; GitHub enables administrator bypass of
   environment protection by default. Moca's two equivalents are `MOCA_EGRESS_ALLOW=*` (Gap K)
   and the `SH_REQUIRE_AUTH` default (proposal 24). Only `MOCA_EGRESS_ALLOW=*` blocks `multi`:
   `MOCA_TENANCY=multi` already refuses to start unless `SH_REQUIRE_AUTH=true`
   (`server-process.ts:70-71`), so that default is a separate matter.

---

## 4. Work that this review does not recommend

- **Do not add SPIFFE and SPIRE only to match ADR-0010.** The Ed25519 token chain already gives
  per-session identity that a workload cannot forge, and the relay verifies it with public keys
  only. SPIRE would add attestation of platform callers, which is Gap A. Client certificates at
  the sidecar (proposal 19) deliver most of that result for much less operating cost. Reconsider
  SPIRE when moca runs several independently operated planes that must attest each other.
- **Do not replace envelope encryption.** The `subject|name` additional authenticated data and
  the key ring already permit key rotation without downtime, and they already defeat a person who
  can write Secrets. Vault Transit changes where the key lives (proposal 16). It is not a reason
  to remove this code.
- **Do not restate risks that moca has already recorded.** The host-wide reach of one egress
  proxy, the absent certificate pinning, the 15-minute revocation delay and the lease residuals
  all appear in the tree with their limits. The lease residuals also carry a signed decision.

---

## 5. Proposed split after review

This document does not stay in `docs/notes/`. `docs/CONTRIBUTING-DOCS.md` assigns each kind of
content a home, and this note holds four kinds. The table below is a proposal. Reviewers should
correct it.

| This document                              | Goes to                                                                        | Why                                                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §0, and Gaps A, B, H, I, J, K, §1.6, §1.7  | `docs/reference/security-model.md`                                             | That page already states what each component holds and what is not enforced. It has the sections these gaps belong in: "Read this first", "Not enforced on any tier", "Designed, not built" |
| Gaps E, F, G                               | `docs/reference/users-and-roles.md`                                            | That page defines subjects, enrollment and roles, and it already has a "Design limits" list                                                                                                 |
| Proposals 7 to 14 (per-task authorization) | A new spec in `docs/specs/`, with a milestone number in `docs/specs/README.md` | This is a design, not a task list. Gaps H, I and J become its Context                                                                                                                       |
| The Gap A decision                         | A new ADR                                                                      | One decision with alternatives. §3.5 supplies the alternatives                                                                                                                              |
| Proposals 1 to 6, 15 to 24                 | GitHub issues                                                                  | Discrete work. Several exist: #823 (Vault), #441 (mTLS), #653 (ADR-0046 phase 2 follow-ups)                                                                                                 |
| §3                                         | Stays a dated note, or reduces to the comparison table and §3.3                | External, partly unverified, and it ages fast. A reference page must not carry it                                                                                                           |

### Two conditions on the merges

1. **`security-model.md` needs a correction pass before it takes anything new.** It is dated
   2026-10-13. Its "Read this first" item 3 states "The control plane has no user allowlist".
   `SH_ALLOWED_SUBJECTS` and the members store now exist
   (`packages/control-plane/src/sandbox-config.ts:30`, `:221`), so that statement now applies to
   the `harness` profile only, which is Gap F. Make the correction pass one change, and the
   addition of new gaps a second change. A single change would mix corrections with additions,
   and a reviewer could check neither.

2. **Nothing here may contradict `sandbox-security-review.md`.** That document carries a signed
   sign-off for lease level 1 (its §6.5) and an unsigned draft for level 2 (its §7.6). This
   review does not revisit either. Where the two documents describe the same risk, the
   sign-off's wording wins.

### What this review does not cover

- The harness path got less attention than the sandbox path. The identity work since October has
  been on the sandbox path, and this review followed it.
- The relay-to-worker hop carries no credential of its own, so a compromised relay can run
  anything in any workspace and the workers do not check who asked. The companion triage covers
  it, with the per-execution authorization designs that would close it.
- No live deployment was tested. Every statement comes from the tree.
- The lease modes were not re-reviewed. `sandbox-security-review.md` §6 and §7 own them.
- Container-tier isolation was not examined. `security-model.md` "Isolation by tier" owns it.
