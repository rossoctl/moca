---
sidebar_position: 10
---

# Troubleshoot

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

This page lists the common problems and their fixes. Start with `mocactl sbx doctor`, which checks
the usual causes and prints the fix for each one, or find your symptom below.

## Start with `mocactl sbx doctor`

Run it in the repository:

```bash
mocactl sbx doctor
```

```
ok - login: logged in to https://<api host> as <your GitHub login>
ok - sandbox: sbx-0f3a9c2e7b1d4a5f6e8c0b2d4a (default) is ready; expires 2026-10-26T09:00:00.000Z, in 6 d 23 h, after 7 d without use
ok - agent config: Claude Code, OpenCode, IBM Bob and Pi use the sandbox MCP server, with every local tool denied in this repository's project config except Bob's, which has no deny list, so its own tools stay available; Pi reads its project files only once the project is trusted; user-level and managed settings are not checked
ok - exec: one `true` in a fresh VM: 412 ms
ok - changes: nothing to pull
ok - recent calls: 42 calls in the last 24 h: p50 380 ms, p95 1210 ms, 1 error (0 not the command's own)
```

It exits 0 when every check passes, else 1, and each failure prints its fix. What they mean:

| Check          | A failure means                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `login`        | Not logged in (run `mocactl sbx login`), not enrolled (send your operator the account it names, `github:<id>` or `oidc:…`; on a deployment that enrolls by group, ask to be added to the group and log in again), or the service is unreachable (check the URL and your network)                                                                                                                                                    |
| `sandbox`      | No sandbox is bound here, it no longer exists, or it is terminated (deleted or expired): `mocactl sbx up` creates a new one. "less than 24 h left": pull its work now                                                                                                                                                                                                                                                               |
| `agent config` | A local tool or auto-memory is enabled again, or the `sandbox` server is missing, in this repository's project files: `mocactl sbx up` merges it again, except over a value you set, which the failure names. For IBM Bob it checks only that the server is there, since Bob has no deny list. It checks the project's files only, not your user-level or managed settings; a local tool you enable there still acts on your laptop |
| `claude code`  | Shown only when it fails: the Claude Code on your `PATH` is older than 2.0.0, so its `MultiEdit`, `LS` and `NotebookRead` tools read or edit files on your laptop and are not denied. Run `claude update`                                                                                                                                                                                                                           |
| `pi`           | Shown only when it fails: the Pi on your `PATH` is older than 1.5.0, the oldest Pi tested with `.pi/mcp.json` and `defaultTools`, so it may run with its local tools and no sandbox server. Run `pi update --self`                                                                                                                                                                                                                  |
| `auto-memory`  | Shown only when it fails: your shell's `CLAUDE_CODE_DISABLE_AUTO_MEMORY` is `0`, `false`, `no` or `off`, which turns auto-memory back on for a plain `claude`. Unset it, or start Claude Code with `mocactl sbx claude`                                                                                                                                                                                                             |
| `exec`         | The sandbox does not answer. Retry in a minute; if it persists, tell your operator (`mocactl sbx doctor --json` is what to send)                                                                                                                                                                                                                                                                                                    |
| `changes`      | A warning, not a failure: the sandbox holds work you have not pulled (`mocactl sbx pull --apply`), or the last push did not finish (`mocactl sbx push`)                                                                                                                                                                                                                                                                             |

## See the API calls a command makes

Set `MOCACTL_DEBUG=http` to print one line per HTTP call to stderr while the command runs:

```bash
MOCACTL_DEBUG=http mocactl sbx list
```

```
[http] GET https://<api host>/v1/sandboxes → 401 (40 ms)
[http] POST https://<api host>/v1/auth/token → 200 (62 ms)
[http] GET https://<api host>/v1/sandboxes → 200 (85 ms) [try 2]
```

- **Each line** shows the method, the full URL (so you can see which control plane was called),
  the status or the transport error's code (such as `UND_ERR_CONNECT_TIMEOUT`), and the time until
  the answer's headers arrived. A streamed answer gets a second line when it ends.
- **`[try N]`** marks the same call made again within one command: here a retry after the login's
  token refresh. The count is per run, so a script that runs the same command twice sees it start
  again at 1.
- **No secrets.** No header and no body is printed, and a secret-looking value in a URL's query is
  printed as `REDACTED`. So the variable works on every command, `login` and `token` included
  (unlike `--record`, which keeps redacted bodies and is refused there).
- **Output is unchanged.** stdout, `--json` included, is the same as without it.
- **Work inside the sandbox is not printed.** `run`, `put`, and the copies `up`, `push` and `pull`
  make travel over gRPC, not HTTP.

## Logging in

- **"this account (…) is not enrolled"** or **"… is no longer enrolled"**: your account is not
  on the deployment's list, or was removed from it. Send whoever runs the deployment the account
  in the message (`github:<id>`, or `oidc:…` on a deployment with single sign-on); on a deployment
  that enrolls by group, ask to be added to the group. Then log in again.
- **TLS errors at login**: the service's certificate is not publicly trusted. Ask your operator for
  its CA and set `NODE_EXTRA_CA_CERTS=<ca.pem>` in your environment.
- **"That sign-in window expired"**: `mocactl sbx login` prints a new code once and waits again.
  When that one expires too, it stops (`the sign-in window expired before it was approved`): run
  `mocactl sbx login` again.

**Logging out.** `mocactl sbx logout` ends this login and deletes `sbx-auth.json` (in
`~/.config/mocactl/`). It is kept apart from any login `mocactl login` made: you can have both,
and logging out of one leaves the other.

## `mocactl sbx up` stops

`up` checks your repository before it creates anything, so a stop leaves no sandbox behind. Fix
the cause its message names, then run `up` again.

- **A file is too large**:

  ```text
  sbx: files over 12 MiB (12582912 bytes) are not pushed (--max-file sets another cap): usage.ndjson (12.4 MiB, 13000000 bytes). Leave them out with .git/info/exclude (yours only) or .gitignore (shared)
  ```

  The agent rarely needs such a file. Leave it out, for yourself only:

  ```bash
  echo usage.ndjson >> .git/info/exclude
  ```

  Or add the same line to `.gitignore`, for everybody. Both work for an untracked file; a tracked
  file is pushed even when a rule ignores it, so first run `git rm --cached <file>`. To push it
  anyway, raise the cap with `--max-file`; a tree over 256 MiB needs `--max-push`.

- **Your Claude Code settings allow a local tool**, and you ran `up --no-move-allow` or are in
  Cortex mode:

  ```text
  sbx: .claude/settings.json: permissions.allow lists local built-in tools (Bash(git status:*)), which would act on this machine; move it to .claude/settings.local.json or delete it (without --no-move-allow, up moves it itself)
  ```

  `up` turns Claude Code's local tools off with a deny list, and an allow rule for one of them
  contradicts it. Without `--no-move-allow`, `up` moves such rules to
  `.claude/settings.local.json` itself, and `rm` moves them back
  ([When your repository allows local tools](sbx-up-flow.md#when-your-repository-allows-local-tools)).
  To do it by hand, move the rules it names there, or delete them. Keep a rule that names a
  sandbox tool, such as `mcp__sandbox__*`. In Cortex mode, which writes no deny list, delete
  them. Do not use `--no-agent-config` to get past this: it writes no agent configuration at all,
  so the agent keeps its local tools and runs every command on your laptop.

- **`.claude/settings.local.json` is not valid JSON**: `up` was about to move allow rules into it
  and stopped, with nothing written. Fix the file, or move the rules by hand.

- **A value conflicts with one `up` writes** (a `sandbox` MCP server of your own, say): the
  message names the file and key. Rename or remove yours.
- **"at most N live sandboxes per user"** or **"the sandbox service is at capacity"**:
  `mocactl sbx quota` shows your cap and `mocactl sbx list` your sandboxes. Pull the work you want
  from one you no longer need, then delete it with `mocactl sbx rm <id>`. At a cap of 0, ask an
  admin.

## The agent

- **Claude Code exits at its first start**: the folder-trust question's highlighted default is
  **No, exit**. Start `claude` again and select **Yes, I trust this folder**
  ([the trust question](connect-agents.md#the-first-claude-asks-about-the-sandbox-server)).
- **The agent still uses its local tools** (it edits files on your laptop): run `mocactl sbx up`
  again, restart the agent from the repository root, and accept the folder trust. `mocactl sbx
doctor` names what is wrong. Check your user-level settings too, which `doctor` does not read.
- **The agent has no tools at all**: you declined the `sandbox` MCP server, which writes
  `disabledMcpjsonServers` to `.claude/settings.local.json`. `mocactl sbx doctor` reports it. Delete
  that key, which `up` never writes, and select **Use this MCP server** the next time Claude Code
  asks
  ([the trust question](connect-agents.md#the-first-claude-asks-about-the-sandbox-server)). Or
  start it with `mocactl sbx claude`, which a past decline does not affect.
- **`claude -p` says the sandbox tools were denied**: Claude Code ignores the project's allow
  rule in a folder it has not trusted yet. Start `claude` there once and accept the trust, or pass
  `--allowedTools 'mcp__sandbox__*'` ([Claude Code in scripts](connect-agents.md#in-scripts)).
- **"Instruction file not loaded (a Read deny rule covers it): CLAUDE.md"**: expected. The deny
  on Claude Code's local `Read` tool also covers your `CLAUDE.md`; the sandbox server gives the
  agent its own instructions. To load your `CLAUDE.md`, see
  [`sbx up --cortex`](../reference/agent-configuration.md#loading-your-projects-claudemd-sbx-up---cortex).
- **"sbx: codex is not on PATH"**: install it (`npm install -g @openai/codex`). The message also
  prints the `codex -c …` line to run by hand, if you have it somewhere else.
- **Codex says it has no credentials** (`✗ auth no Codex credentials were found`): that is Codex's
  own account, not your sandbox login: run `codex login`, or set `OPENAI_API_KEY`.
  `codex doctor | grep -A3 "auth "` names which one it found.
- **Codex edits files on your laptop instead of in the sandbox**: check you started it with
  `mocactl sbx codex` (or the `-c mcp_servers.sandbox=…` line), and that `/mcp` in the TUI lists
  the `sandbox` tools. `mocactl sbx doctor` does not check Codex, which keeps nothing in your
  repository, and its `unified_exec` tool cannot be turned off: add `-c sandbox_mode="read-only"`
  if you want Codex's own confinement too.
- **Bob is not using the sandbox tools**: most often the prompt did not name them, and Bob used its
  own: `Execute Command` in the call block means your laptop, `Bash (sandbox)` means the sandbox.
  Ask again with "using the sandbox bash tool, …"; telling it not to use local tools does not
  work. Failing that, check the server is there
  ([IBM Bob](connect-agents.md#ibm-bob)).
- **Bob says `too many arguments`**: Bob 2.0.9 takes no bare prompt. Use `bob -p "…"`,
  `bob run "…"`, or `bob chat`.
- **Bob says `Bob API key is required`**: that is Bob's own account, not your sandbox login. Set
  `BOB_API_KEY`, or start `bob chat` and log in there.
- **Bob says a folder `is not a trusted folder`**: choose a trust level in `bob chat`, or pass
  `--trust`. Prefer the former: `--trust` takes the default grant without showing you what it is.
- **The agent reports a missing compiler** (`go: command not found` and the like): the template
  does not carry that toolchain. `mocactl sbx templates list` shows what each one carries; pick
  another with `mocactl sbx up --template <id>`, or
  [make your own](template-from-image.md).
- **`read` says an image "is a binary file (… bytes); not shown"**: `read` sends only JPEG, PNG,
  GIF and WebP files as images, and not an animated PNG. Have the agent convert another format to
  PNG in the sandbox. If the file is one of those, your `mocactl` is older than image support in
  `read`: [upgrade it](set-up.md#install-or-upgrade-mocactl), then restart the agent so that it
  starts the new `mocactl sbx mcp`.
- **`read` refuses an image as "over the 3.4MB" or "over the 3000 pixels a side"**: `read` does
  not resize images
  ([What the agent's tools return](../concepts/limits.md#what-the-agents-tools-return)). The
  refusal gives the agent an ImageMagick command that makes a smaller copy in `/workspace/.sbx`.
  If the template has no ImageMagick, the agent can install Pillow into `/workspace` with pip and
  use that instead.
- **`read` refuses an image that "is cut short"**: the file ends before its image data does.
  Usually it is still being written (a screenshot or plot in progress) or is a partial
  download. Have the agent read it again once the file is complete, or download it again.
- **`read` refuses a JPEG as "lossless", "hierarchical", "arithmetic-coded" or "12-bit"**: the
  model's API may not decode that kind. The refusal gives the agent a command that makes an
  ordinary JPEG copy.
- **`read` says an image is "not shown, since images are turned off for this server"**: the
  agent was started with `MOCACTL_SBX_READ_IMAGES=0`. Unset it and restart the agent.
- **The model's API refuses a request as too large (`request_too_large`), or as holding too many
  images, after the agent has read many images**: every request carries every image read so far
  in the conversation
  ([What the agent's tools return](../concepts/limits.md#what-the-agents-tools-return)). Start a
  new conversation.
- **The agent's model rejects a request because it holds an image**: the model takes no images.
  Start the agent with `MOCACTL_SBX_READ_IMAGES=0`, so that `read` describes images instead of
  sending them
  ([What the agent's tools return](../concepts/limits.md#what-the-agents-tools-return)). Then
  start a new conversation: the old one may still carry the image.

## Commands and pulls

- **"sandbox busy: …"**: another call on your sandbox is still running (another terminal, or a
  parallel agent). Wait for it, or retry.
- **"sandbox failure: … no live worker for sandbox …"**: the template's worker is not attached,
  usually because the KVM host is down or being maintained. For a template made with
  `mocactl sbx templates create`, `mocactl sbx templates show ID` says why, when its host has
  reported a reason: in a sentence (`why`), or as a code in the build's row
  (`unavailable (memfile_mismatch)`). If it names a reason listed under [Templates](#templates), do
  what that entry says; otherwise there is nothing you can fix: tell your operator, and wait.
- **"template busy; retry later"**: too many users on that template at once. Retry in a while.
- **`403` or `CONNECT tunnel failed` from `curl`, `pip` or `git`**: the host is not on the
  deployment's egress allowlist, or the template has no egress. Retrying does not help: ask your
  operator to add the host, and name it ([Reach the network](work-with-a-sandbox.md#reach-the-network)).
- **"the sandbox has changes not yet pulled"** (from `push` or `rm`): pull them first
  (`mocactl sbx pull --apply`), or pass `--force` to discard them.
- **"the patch writes … which could run commands on this machine"** (from `pull --apply`): the
  agent changed agent configuration or hooks, which a pull never writes. Nothing was applied. See
  [Files a pull never writes](push-and-pull.md#files-a-pull-never-writes).
- **"the patch does not apply here"** (from `pull --apply`): your working tree changed the same
  lines since you pushed. Commit or stash your edits, or save the patch with
  `mocactl sbx pull -o FILE` and merge it by hand.
- **"the sandbox expires in N s; pull your work now"**: the sandbox is in its last minute, too
  short for a command to run, so even a pull can no longer reach it. In the minutes before, commands
  still run, with their timeout cut to what is left: pull then.
- **"sandbox has expired"** or **"sandbox was deleted"** (the agent sees "sandbox expired on …; run
  `mocactl sbx up` for a new one"): the sandbox is gone; `up` makes a new one and pushes your
  tree.

## Credentials

- **"this sandbox service does not offer egress credentials"**: your operator has not turned the
  feature on. Nothing is wrong with your setup.
- **A stored-credential service answers `401` or `403`**: the credential the proxy injects is
  stale: a token past its expiry, or revoked at the service. The injection itself worked: the request reached the service carrying your
  token and the service refused it. Mint a fresh token and store it again under the same name.
  Right after `credentials add`, wait a minute: the proxy may still answer from its cache.
- **`502 upstream_unverified`**: the service's CA is not trusted by the host's proxy. That is your
  operator's to fix. See [Use credentials](egress-credentials.md).

## Templates

- **"refused by policy rule …"** (a template create): the rule the create failed and why;
  `mocactl sbx templates create … --dry-run` checks most of them before you send it, and
  `mocactl sbx policy` lists the profiles' envelopes. **"over your … quota"**: `mocactl sbx quota`.
  Every rule, with what to change: [When a create is refused](template-from-image.md#8-when-a-create-is-refused).
- **"this deployment has no host that builds templates"** (a template create): the deployment
  has no build host, so nothing could ever build your template. Nothing was queued. Ask your
  operator to add one, or use the templates it already has (`mocactl sbx templates list`).
- **A template build stays `queued`**: `mocactl sbx templates show ID` and `templates follow` say why
  when no host can take it now. With no reason shown, a host takes it at its next poll, within
  about 2 minutes.
  - **this deployment has no host that builds templates**: its build hosts were removed after
    your build was queued. Tell your operator, or cancel it (`templates cancel ID --build B`).
  - **no build host has reported recently**: the host agent may not be installed or running. Tell
    your operator.
  - **every build host is below its disk floor**: tell your operator if it lasts.
  - **every build host is busy with other builds**: it's claimed when one finishes.
- **"making templates isn't enabled for you on this deployment; ask an admin"** (a template create,
  `403 templates_not_enabled`): your memory allowance is 0. Nothing was queued. Ask an admin for
  an allowance ([Your memory allowance](templates.md#your-memory-allowance)).
- **"your memory allowance (N MiB) is full: this build takes X MiB, and your active templates hold
  Y MiB"**, or **"this build takes X MiB, more than your whole memory allowance (N MiB)"** (an
  activation, `429 quota_exceeded`): a build's cost is its guest RAM plus 128 MiB. When X alone is
  more than N, freeing can never make room for it: ask an admin for a bigger allowance, or activate
  a smaller template. Otherwise the active builds of your templates, whoever uses them, leave too
  little for this one: free some
  ([Free your allowance](templates.md#your-memory-allowance)), or ask an admin for more.
  On another user's template, **"the owner's memory allowance is full (…)"** is the same: its
  owner frees it, or asks an admin for more. **"more than …'s whole memory allowance"** is too,
  and only a bigger allowance helps: its owner asks an admin.
- **"… cannot become active: unavailable: its worker is not installed on its host (an operator
  installs it)"** (from `templates activate --wait`), or **"template '…' build … cannot start: its
  worker is not installed on host …"** (a sandbox create, or a command such as `run` or `put`):
  tell an operator, or, for a build registered before auto-install was turned on, retire it and
  create it again ([step 6 of the tutorial](template-from-image.md#6-activate-it-and-try-it)). With
  _its worker failed to start_ instead, an operator must look at the host.
- **"waiting: unavailable: installing its worker failed; the host tries again every 5 minutes"**, or
  **"template '…' build … cannot start yet: installing its worker on host … failed (…); the host
  tries again in N s"**: the host retries on its own. If it still fails after a few retries, tell
  an admin.
- **"every host holding this build reports its memory file missing or not the guest's size
  (rebuild it)"** (an activation, a sandbox create, a sandbox token mint or a command such as
  `run`, `409 template_unavailable` with `reason: memfile_mismatch`), or `templates activate --wait`
  exiting 1 with "cannot become active: unavailable: every host holding it reports its memory file
  missing or not the guest's size (rebuild it)"; `templates show` gives the code in the build's
  row, `unavailable (memfile_mismatch)`. The host's snapshot is the wrong size, or it is gone from
  the host (an operator removed it by hand). Waiting won't fix it. Delete the sandboxes on the build first
  (a retire is refused `409 build_in_use` while one runs on it or a session is pinned to it),
  retire the build and wait for it (`mocactl sbx templates retire ID --build B --wait`), then
  create it again; or change the spec or image. On a template you don't own, tell its owner.
- **Exit 5**: a `templates follow`, `templates activate --wait` or `templates retire --wait`, or a
  create waiting for a queue slot, ran out of time, with what it was waiting for; nothing was
  undone. Run it again, or with a longer `--timeout`
  ([Waits and their exit codes](templates.md#waits-and-their-exit-codes)).
- **Exit 130**: Ctrl-C stopped a `templates follow`, or a create waiting for a queue slot. A build
  already queued goes on (`templates cancel ID --build B` withdraws it); a spec not yet posted was
  not.
