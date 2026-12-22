---
sidebar_position: 6
---

# Use credentials

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

The sandbox has no network of its own, but your operator may allow it to reach a few services
(GitHub, say) through a proxy on the host. **Credential injection** lets those calls carry _your_
token without the token ever entering the sandbox. You store the token once with `mocactl sbx
credentials add`; the host's proxy adds it to requests for the services you stored it for, and only
for your sandboxes. A second user's sandbox gets none of it.

Inside the sandbox, tools see only the placeholder `moca-placeholder` (in `GH_TOKEN`, for
example). It is not a secret and is useless anywhere else: sent straight to GitHub, it gets a
`401`. The real token is not in the sandbox's environment, its files or its memory.

## GitHub

1. Create a **fine-grained personal access token** on GitHub, limited to the repositories your
   sandboxes need and to the permissions you want the agent to have. Moca does not narrow it
   further: the token's scope is your limit.
2. Store it, reading it from a file or stdin so it stays out of your shell history:

   ```bash
   mocactl sbx credentials add github --preset github < token.txt
   ```

   The `github` preset covers `github.com` (git over HTTPS) and `api.github.com` (`gh`).
   `mocactl sbx credentials presets` lists the others.

3. Wait a minute, then check from the sandbox:

   ```bash
   mocactl sbx run -- sh -c 'curl -s -o /dev/null -w "%{http_code}\n" \
     -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/user'
   ```

   `200` means the proxy injected your token: in the sandbox, `GH_TOKEN` is still
   `moca-placeholder`. `401` means no credential was injected. The proxy caches a missing
   credential for up to 60 s by default, so a check right after `credentials add` may still say
   `401`; there is nothing to add again. A `401` that persists past that minute may mean the
   proxy is not injecting for your account (your account may not be enrolled for the sandbox
   service on that deployment) — ask your operator; but an expired or revoked stored token
   answers the same `401`, so re-store a current one first. If your sandbox was created before
   your deployment carried this fix, delete and recreate it — an existing record keeps the
   enrollment decision it was created with.

In the sandbox, `git clone`, `git push` and `gh pr create` now work against those repositories.

The `github-mcp` preset does the same for GitHub's remote MCP server (`api.githubcopilot.com`);
the same token works, and `.mcp.json` needs no token. `api.githubcopilot.com` is not on the default
egress allowlist: the operator must add it, or the preset gets `403 destination_denied`.

## List and delete

```bash
mocactl sbx credentials list       # names and destinations, never the secret (--json for scripts)
mocactl sbx credentials delete github
```

Injection stops **within about a minute** of a delete (the proxy caches a credential for up to
60 s by default; ask your operator for the exact value). A request already open finishes with the
token it started with; no new request carries it. Also revoke the token on GitHub if you think it
leaked.

## Internal services and MCP servers

Any other service works the same way, if your operator has allowlisted it and made it reachable
from the host (`MOCA_EGRESS_PERMIT_CIDRS` for its address range, `MOCA_EGRESS_UPSTREAM_CA` for a
private CA). Ask them first. Then:

```bash
mocactl sbx credentials add jira --host jira.corp.example:8443/api < token.txt
mocactl sbx credentials add docs-mcp --host mcp.corp.example/docs --kind bearer < token.txt
```

A destination is `host[:port][/prefix]`: the port defaults to 443, and a prefix limits the token
to that path (several MCP servers behind one gateway each get their own). Wildcard hosts are not
supported. Two of your credentials cannot hold the identical destination (`destination 'github.com' is
already held by credential 'github'`, `409 destination_conflict`); nested prefixes such as `mcp.corp.example` and `mcp.corp.example/jira` are fine, and the longest matching prefix wins.

## Limit a credential to some sandboxes

By default a credential reaches all of your sandboxes. To give one role a stronger token than
another (read-only for a reviewer, write access for the sandbox that pushes), **scope** the stronger
credential to sandboxes by label. `mocactl sbx up` labels each sandbox with a `project`, one per
worktree, and `--here` scopes to the worktree you are in; the scope survives `sbx up` replacing an
expired sandbox. Give each role its own worktree: two sessions in one worktree share one sandbox.

```bash
# The default token, for every sandbox:
mocactl sbx credentials add github-read --preset github < read-token.txt

# The write token, only for sandboxes of this worktree:
cd ~/src/app-writer
mocactl sbx credentials add github-write --preset github --here < write-token.txt
mocactl sbx credentials list    # the SCOPE column: all, or the labels
```

Where a scoped credential applies to a destination, it replaces your unscoped ones for it; other
sandboxes keep using the unscoped credential. Two credentials for one destination at the same
level are still refused.

To change a scope later, without the secret (here `github-write` from above, and the unscoped
`jira` credential from the previous section):

```bash
mocactl sbx credentials grant github-write --label team=infra   # add a target (default: --here)
mocactl sbx credentials revoke github-write --label team=infra  # remove one; the credential stays
mocactl sbx credentials grant jira --only --here                # restrict an unscoped one: preview
mocactl sbx credentials grant jira --only --here --yes          # ... and write
mocactl sbx credentials scope jira --all                        # reach every sandbox again
```

`scope --all` and `grant --only` are refused (`409 destination_conflict`) when another of your
credentials would then hold the same destination at the same level: `scope github-write --all` is,
while `github-read` reaches every sandbox, and so is `grant github-read --only --here` in the
worktree `github-write` is scoped to.

`--label K=V` (repeatable) matches sandboxes that carry every label, set with `sbx create --label`;
`--sandbox NAME` means the project of that sandbox. `grant --only` first lists the sandboxes that
would lose the credential and writes only with `--yes`. Revoking the last target leaves a
credential that reaches no sandbox; `delete` removes it.

- **A revoke takes up to 60 s by default, 300 s at most**, as the proxy's cache expires. Delete
  the token at the provider to stop it at once.
- **Scoping holds for agents kept inside their sandbox.** An agent running on your machine with
  a shell and your `mocactl` login can run commands in another of your sandboxes, or create one with
  the same labels, so the scope does not stop it.
- If the operator rolls the control plane back to a version without scopes, scoped credentials
  stop matching (they hide, they do not widen). A control plane without scopes makes `mocactl`
  refuse to store one.

## Kubernetes and OpenShift clusters

A cluster API server is an internal service like any other, with two things special about it.
Its certificate is signed by the cluster's own CA, so the operator must trust that CA upstream
(`MOCA_EGRESS_UPSTREAM_CA`) — without it, every request dies as `502 upstream_unverified`
_before_ credentials are considered. And `kubectl`/`oc` refuse to run without credentials of
their own, so the sandbox needs a kubeconfig holding a placeholder: the proxy replaces it in
flight, and the placeholder authenticates nothing by itself.

`deploy/sbx/examples/ocp-cred-prepare.sh` in the Moca repository does the whole sequence: a
read-only service account and a 7-day token on the cluster (both overridable), the token stored
as the egress credential, a placeholder kubeconfig in the sandbox, and an in-situ test. The
kubeconfig it writes is the part worth understanding:

```yaml
apiVersion: v1
kind: Config
clusters:
  - name: sandbox-egress
    cluster:
      server: https://api.cluster.example:6443
users:
  - name: via-egress
    user:
      token: moca-placeholder
contexts:
  - name: sandbox-egress
    context:
      cluster: sandbox-egress
      user: via-egress
current-context: sandbox-egress
```

No `certificate-authority-data` is needed: the sandbox already trusts the proxy's CA, which is
what presents the server certificate. Then, in the sandbox:

```bash
KUBECONFIG=kubeconfig.yaml kubectl get nodes
```

For one-off commands the file can be skipped: `kubectl --server https://api.cluster.example:6443
--token moca-placeholder get pods` works the same way.

## Things to know

- **`this sandbox service does not offer egress credentials`** means your operator has not enabled
  the feature. Nothing is wrong with your setup.
- If your enrollment comes from your login's group (an operator-configured IdP group), the
  create-time group mark answers the injection lookup for the sandbox's whole life: an operator
  unenrolling you stops injection for sandboxes created under other enrollment sources, but for
  yours it takes deleting the sandbox.
- A service the proxy has no credential of yours for is passed through untouched, so a `curl`
  there sends only what you give it.
- An upstream can send back a cookie it minted from your token, or echo the request's headers in
  a response; either would reach the sandbox. Use narrowly scoped, short-lived tokens, and store
  only services your operator trusts.

Tested on a Moca Sandbox deployment at v0.12.0 with mocactl from main, 2026-12-09: the `github` preset
(`200` with the placeholder), and a bearer credential on a path prefix. The Kubernetes example is
_(unverified)_.
