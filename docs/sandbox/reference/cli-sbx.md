---
sidebar_position: 1
---

# `mocactl sbx` reference

This page lists every `mocactl sbx` command, flag, environment variable and exit code, generated
from the CLI's own help. `mocactl sbx --help` lists the commands one line each, with no flags;
`mocactl sbx COMMAND --help` prints that command's entry below in full. For the commands in
context, start at the [Moca Sandbox overview](../user-guide.md).

<!--
For contributors: the block below is generated from SBX_ABOUT and SBX_USAGE in
packages/mocactl/src/sbx/cli.ts, and a test fails when the two disagree. To update it after
changing the help text, run:
UPDATE_SBX_REFERENCE=1 pnpm -C packages/mocactl exec vitest run test/sbx-reference.test.ts
-->

<!-- BEGIN GENERATED: mocactl sbx --help -->

```text
An sbx sandbox is a workspace on the sandbox service, made from a template, where your coding
agent's commands run in isolated VMs. In a git repository, `mocactl sbx up` creates or reuses one,
copies the working tree into its /workspace and points Claude Code, OpenCode, IBM Bob and Pi, in
this repository, at the sandbox's tools: their reads, edits and commands then run in the sandbox
service's VMs, not on this machine (Bob's local tools stay available: it has no deny list). Your
source files stay as they are, apart from the agent configuration `up` adds. The copy is not kept
in sync: `mocactl sbx push` sends later local edits, and `mocactl sbx pull --apply` applies the
agent's edits here as a patch. /workspace is kept between commands; the sandbox ends after a period
without use (7 days by default). Without a repository, `mocactl sbx create` makes one (from the
default template, or `--template ID`), and `run` and `put` use it by ID; `proc` needs one
made with `--mode lease+processes`. (A `mocactl harness` session's tools run in a sandbox of
moca's own server, SH_CONTROL_PLANE_URL: these commands do not see it.)

usage (the sandbox service):
a repository's sandbox, in the order you use it:
  mocactl sbx login [--control-plane-url URL] [--no-browser]
                                                 log in with the GitHub device flow
                                                 (--control-plane-url: the sandbox service's URL;
                                                 --no-browser: only print the sign-in URL and code)
  mocactl sbx login --test-user N                log in as test user N with no browser, for tests
                                                 (--test-user: the user's 1-based index; needs a
                                                 combined control plane's SH_TEST_USERS, and the
                                                 shared secret in MOCA_TEST_USER_SECRET)
  mocactl sbx up [--template T] [--name N] [--include-secrets] [--max-push MiB] [--max-file MiB]
                 [--no-agent-config] [--no-move-allow] [--cortex] [--lifetime DURATION]
                 [--lease-hints | --no-lease-hints]
                                                 in a git repository: create or reuse its sandbox,
                                                 push the working tree, bind it in .sbx/sandbox.json,
                                                 and point Claude Code, OpenCode, IBM Bob and Pi at
                                                 the sandbox's MCP tools, with their local tools
                                                 denied (Bob's cannot be: it has no deny list)
                                                 (merged into .mcp.json, .claude/settings.json,
                                                 opencode.json, .bob/settings.json, .bob/mcp.json,
                                                 .pi/mcp.json, .pi/settings.json, CLAUDE.md,
                                                 AGENTS.md; a value there that conflicts
                                                 stops up before anything is done, except an
                                                 allow rule for a local tool in
                                                 .claude/settings.json, which up moves to
                                                 .claude/settings.local.json, where its deny
                                                 list outranks it, and rm moves back)
                                                 (a reused sandbox with changes not yet pulled is
                                                 left unpushed, with a warning, and up exits 0)
                                                 (--template: a new sandbox's template, default
                                                 'default'; a bound sandbox of another template is
                                                 refused, an unbound one is left and a new sandbox
                                                 created; matched by bare id, so ID:TAG or
                                                 ID@BUILD never reuses one; --name: a new
                                                 sandbox's name, as sbx create's (a second live
                                                 one of the name is refused; default: a made-up
                                                 adjective-surname); --include-secrets:
                                                 push .env*, *.pem, *.key and id_* files too;
                                                 --max-push: refuse a tree over MiB, default 256;
                                                 --max-file: refuse a file over MiB, default 12;
                                                 --no-agent-config:
                                                 write no agent configuration, only push and bind;
                                                 --no-move-allow: stop on such an allow rule
                                                 instead of moving it)
                                                 (--cortex: Cortex v0.9.3+ blocks the local tools
                                                 instead of a deny list, so Claude Code loads the
                                                 project's CLAUDE.md; kept by later runs)
                                                 (--lifetime: a new sandbox ends after DURATION
                                                 (36h, 14d, 90m or seconds; at least 1 h) without
                                                 use; default: the deployment's, 7 d; at most its
                                                 maximum, 30 d by default; a reused sandbox keeps
                                                 its own)
                                                 (--lease-hints: report Claude Code's turns to the
                                                 lease: leaseHints in .sbx/sandbox.json, and
                                                 sbx hook in .claude/settings.local.json, kept
                                                 out of git; kept by later runs, taken back by rm
                                                 or --no-lease-hints)
  mocactl sbx claude [-- CLAUDE_ARGS ...]        run Claude Code on this sandbox's MCP tools, for
                                                 one run (--mcp-config + --strict-mcp-config,
                                                 nothing written, no approval asked: the first
                                                 bare claude session's approval question is why
                                                 this exists, #577). Its tools are allowed
                                                 (--allowedTools), so a headless claude -p run
                                                 works in any folder, trusted or not; an
                                                 interactive session still asks the folder-trust
                                                 question once. The session loads no MCP server
                                                 but the sandbox's; run claude yourself for your
                                                 own servers. Its local tools are denied
                                                 (--disallowed-tools) from any directory,
                                                 except in a repo up --cortex set up, where
                                                 Cortex blocks them. Auto-memory is off in every
                                                 mode (CLAUDE_CODE_DISABLE_AUTO_MEMORY=1)
  mocactl sbx codex [-- CODEX_ARGS ...]          run Codex CLI on this sandbox's MCP tools, for one
                                                 run (-c, nothing written: Codex reads no
                                                 project-local config, so up cannot configure it).
                                                 Its shell tool is off, but unified_exec cannot be
                                                 disabled, so local execution is restricted, not
                                                 denied: use Codex's own sandbox_mode as well
  mocactl sbx mcp [--sandbox SANDBOX]            the stdio MCP server for Claude Code / OpenCode
                                                 (--sandbox: the sandbox it serves;
                                                 MOCACTL_SBX_READ_IMAGES=0: read describes an
                                                 image instead of sending it, for a model that
                                                 takes no images)
  mocactl sbx hint turn-start|turn-end|waiting-on-user|session-end [--session S | --agent-pid PID] [--sandbox SANDBOX]
                                                 tell the lease where the agent's turn is (for
                                                 agent hooks): the one live sbx mcp here,
                                                 --session S's, or the one whose current parent
                                                 is --agent-pid PID; nothing with none or
                                                 several; at most 5 s; always exits 0, saying why
                                                 on stderr (--sandbox: the sandbox whose lease it
                                                 is)
  mocactl sbx hook EVENT --agent claude-code [--sandbox SANDBOX]
                                                 an agent hook's command (sbx up --lease-hints
                                                 installs it): reads the hook's JSON on stdin,
                                                 maps EVENT to a hint and sends it with sbx hint,
                                                 detached; prints nothing and always exits 0
                                                 (--agent: whose events; --sandbox: as sbx hint's,
                                                 default MOCACTL_SBX_HOOK_SANDBOX, which sbx
                                                 claude --sandbox sets)
  mocactl sbx run [--sandbox SANDBOX] [--timeout S] [-- CMD ...]   run CMD (or the script on stdin) in /workspace
                                                 (CMD's words are quoted, so they run exactly as typed:
                                                 for pipes, $VARS or globs use stdin or -- sh -c '...';
                                                 exit: the command's code; 124 timed out or killed;
                                                 125 sandbox failure; 75 refused before it started,
                                                 every try (retried MOCACTL_SBX_BUSY_RETRIES times,
                                                 default 4, at most 20; nothing ran); 130
                                                 interrupted; --timeout: S seconds, by default and
                                                 at most the sandbox token's lifetime minus 60 s;
                                                 --sandbox: the sandbox to run it in)
  mocactl sbx put PATH [--sandbox SANDBOX] [--fromfile FILE]   write stdin (or FILE) to PATH under /workspace
                                                 (stdin: at most 14 MiB; --fromfile: a local file of
                                                 any size, sent in 14 MiB parts and written to PATH
                                                 whole; a refusal before start: retried, 75, as
                                                 run's; --sandbox: the sandbox to write to)
  mocactl sbx status [--sandbox SANDBOX]         the files the sandbox has changed since the last
                                                 pull, biggest first, with their sizes and line
                                                 counts (a new or removed directory of over 20
                                                 files is one line), then the patch's size and
                                                 whether one pull carries it (at any size; changes
                                                 nothing; --sandbox: the sandbox to look at)
  mocactl sbx pull [--apply] [-o FILE] [--exclude PATH]... [PATH ...]
                                                 the sandbox's changes as a patch, on stdout or in
                                                 FILE (--apply: apply it here, list the files it
                                                 changed, then advance the sandbox's baseline;
                                                 PATH: only the changes there, a file or a
                                                 directory, from here; --exclude: not those; the
                                                 rest stays to pull)
  mocactl sbx push [--force] [--include-secrets] [--max-push MiB] [--max-file MiB]
                                                 push the working tree again
                                                 (refused while the sandbox has changes not yet
                                                 pulled, unless --force; .env*, *.pem, *.key and
                                                 id_* stay behind unless --include-secrets;
                                                 --max-push: refuse a tree over MiB, default 256;
                                                 --max-file: refuse a file over MiB, default 12)
  mocactl sbx list [--all] [--include-deleted] [--json]
                                                 your sandboxes (--all: everyone's; admins only;
                                                 --include-deleted: also those sbx rm ended or
                                                 dismissed)
  mocactl sbx doctor [--sandbox SANDBOX] [--json]
                                                 check login, sandbox, agent config, exec and recent
                                                 calls (exit 0 when every check passes, else 1;
                                                 --sandbox: the sandbox to check)
  mocactl sbx rm [SANDBOX] [--keep-config] [--force] [--json]
                                                 delete a sandbox (its lease ended first), or take
                                                 an expired one off sbx list; for the bound one,
                                                 also take back the agent configuration sbx up
                                                 added, and .sbx/ (unless --keep-config)
                                                 (refused while the sandbox has changes not yet
                                                 pulled, unless --force, or when that cannot be
                                                 checked)
  mocactl sbx logout                             end the sandbox-service login (deletes sbx-auth.json)

a sandbox by hand: create one, its lease and processes, a direct client:
  mocactl sbx create [--template ID[:TAG|@BUILD]] [--name N] [--label k=v ...] [--seed]
                     [--mode per-exec|lease|lease+processes] [--idle-timeout S] [--cache-drop S]
                     [--lifetime DURATION] [--json]
                                                 create a sandbox; prints its id; --template: its
                                                 template, at a TAG or one BUILD (default: default,
                                                 at its default tag); --name: a name sbx list shows
                                                 (a-z, 0-9 and -, not first; at most 63; unique
                                                 among your live sandboxes; default: a made-up
                                                 adjective-surname, such as eager-hopper);
                                                 --label: a key=value label (repeatable, at
                                                 most 16);
                                                 --seed: run the served build's seed, then check
                                                 /workspace is a clean tree (its HEAD becomes the
                                                 baseline pull and rm measure changes from);
                                                 --mode (default per-exec): a lease mode keeps the
                                                 guest between commands (the deployment must allow
                                                 it; an upgrade, so only from a terminal);
                                                 --idle-timeout: the lease ends after S idle
                                                 seconds (default: the worker's);
                                                 --cache-drop: the guest drops its clean page
                                                 cache after S idle seconds (default: the
                                                 worker's);
                                                 --lifetime: the sandbox ends after DURATION (36h,
                                                 14d, 90m or seconds; at least 1 h) without use
                                                 (default: the deployment's, 7 d; at most its
                                                 maximum, 30 d by default)
  mocactl sbx get [SANDBOX] [--json]             a sandbox's name, owner, template, build (the
                                                 one it was created from, with that build's memory
                                                 and vCPUs), state and times; its mode; its epoch
                                                 (raised by each accepted mode change, so the
                                                 worker can tell it has the latest); its idle
                                                 timeout and cache drop (always shown, used only
                                                 in a lease mode); and its lease's state (a lease
                                                 mode the worker has not taken yet is sent again)
  mocactl sbx mode per-exec|lease|lease+processes [SANDBOX] [--idle-timeout S] [--cache-drop S]
                                                 change the sandbox's mode (an upgrade only from a
                                                 terminal; --idle-timeout: the lease's S idle
                                                 seconds; --cache-drop: its page-cache drop
                                                 delay; each kept unless given); a
                                                 worker that cannot be reached takes it at the next
                                                 command; a downgrade to per-exec ends the lease;
                                                 lease+processes to lease keeps it and stops the
                                                 tracked processes (it prints those it stopped)
  mocactl sbx reset [SANDBOX]                    end the sandbox's lease: the next command starts a
                                                 new guest (/tmp, installs outside /workspace and
                                                 background processes are gone)
  mocactl sbx proc start [--name N] [--cwd D] [SANDBOX] -- CMD ...
                                                 start CMD as a tracked process, which outlives the
                                                 command (lease+processes only; CMD quoted as run's;
                                                 --cwd: D, inside /workspace; --name: N, unique
                                                 among the running ones); prints its id, name and pid
  mocactl sbx proc list [SANDBOX] [--json]       the tracked processes: id, name, pid, state
                                                 (running, exited(code) or killed(signal)), age and
                                                 memory; an exited one stays until the lease ends
  mocactl sbx proc logs (NAME|ID) [--tail N] [--raw] [SANDBOX]
                                                 the last N lines (--tail, default 200) of a tracked
                                                 process's stdout and stderr; on a terminal its
                                                 control sequences are removed (--raw keeps them;
                                                 piped output is always as written)
  mocactl sbx proc stop (NAME|ID) [--signal S] [SANDBOX]
                                                 send signal S (--signal, default TERM), then kill
                                                 what is left after 10 s; prints its final state
                                                 (the process: its name, or its id, p<n> or n; the
                                                 SANDBOX is the sandbox's)
  mocactl sbx token [SANDBOX] [--renew-every S] [--json]
                                                 print a fresh sandbox token (15 minutes by default);
                                                 --renew-every: a new line every S seconds until stopped
  mocactl sbx auth token [--json]                print the sbx login's API token, refreshing it
                                                 if needed
  mocactl sbx env [SANDBOX]                      shell exports for a direct sandbox/v1 client
  mocactl sbx egress [SANDBOX] [--json | --ndjson | --verify]
                                                 what the sandbox reached through its host's egress
                                                 proxy: per host, and whether the log is complete;
                                                 --ndjson prints the log whose sha256 its end record names;
                                                 --verify checks the log served against the control
                                                 plane's summary of it (sha256 and count; once the log
                                                 is sealed, at the host janitor's first sweep at least
                                                 10 minutes after the end, it is final)

the credentials the host swaps in:
  mocactl sbx credentials list [--json]         the credentials the host swaps into your sandboxes' HTTPS requests
  mocactl sbx credentials add NAME (--host DEST ... [--kind K] | --preset ID)
                                       [--here | --label K=V ... | --sandbox S]
                                                 store one (the secret is read from stdin, never argv);
                                                 --host: where it is swapped in, DEST is
                                                 host[:port][/prefix] (repeatable); --kind: K is
                                                 bearer (default), basic, api-key, oauth2-token
                                                 (basic: stdin is username=... and password=...
                                                 lines); --preset: a preset's hosts and kind
                                                 instead (sbx credentials presets lists them; it
                                                 may also store NAME-<suffix> credentials);
                                                 a target stores it scoped to that sandbox's labels;
                                                 without one a new credential reaches every sandbox
                                                 and a stored one keeps its scope; --here: this
                                                 worktree's project; --label: sandboxes with every
                                                 K=V (repeatable); --sandbox: the project of sandbox
                                                 S (an id or name)
  mocactl sbx credentials grant NAME [--here | --label K=V ... | --sandbox S] [--only [--yes]] [--json]
                                                 add a target (default: this worktree's project) to
                                                 NAME's scope; --only restricts a credential that
                                                 reaches every sandbox: it previews the sandboxes
                                                 that would lose it, and --yes writes; --here, --label
                                                 and --sandbox name the target as for add
  mocactl sbx credentials revoke NAME [--here | --label K=V ... | --sandbox S] [--json]
                                                 remove a target (--here, --label and --sandbox name it
                                                 as for add); the credential is kept
  mocactl sbx credentials scope NAME --all [--json]
                                                 --all: NAME reaches every sandbox again
  mocactl sbx credentials presets [--json]       the presets `add --preset` knows
  mocactl sbx credentials delete NAME            delete one

templates: what a sandbox is created from:
  mocactl sbx templates list [--mine | --owner SUBJECT] [--all] [--json]
                                                 the templates a sandbox can be created from: kind,
                                                 onboarding, readiness, tags, the memory each of
                                                 yours is charged now, and where a failed build
                                                 ended. Retired ones are left out (yours stay while
                                                 charged) and counted; --all lists them. --mine or
                                                 --owner lists one owner's; --json is unfiltered
  mocactl sbx quota [--json]                     your template quotas and use, your memory
                                                 allowance (what it is charged with, if one
                                                 applies), and your live-sandbox cap
  mocactl sbx settings [--json]                  the settings that apply to you: your quotas and
                                                 use, the limits your sandboxes are created under
                                                 (modes, idle and cache-drop ceilings, lifetimes,
                                                 caps), the image registries and the profiles a
                                                 template may name; each with its source and who
                                                 may change it
  mocactl sbx policy [--verbose] [--json]        the deployment's template policy: profiles (size,
                                                 egress, gate record, rules), what each rule means,
                                                 image registries, quotas; --verbose adds its digest
                                                 and provenance record
  mocactl sbx policy apply --file F [--expect DIGEST] [--dry-run | --yes] [--json]
                                                 set the whole policy from --file F: the output of
                                                 `sbx policy --json`, edited (its digest is the
                                                 one read), or the bare policy with --expect
                                                 DIGEST. Prints what changes, field by field, then
                                                 the control plane's dry run of the write: would
                                                 apply (with the builds it would make private) or
                                                 refused, with its message (exit 1). Neither
                                                 stores or changes the policy or adds an audit
                                                 entry (a deployment that has never stored a
                                                 policy records the default on its first read,
                                                 as GET /v1/policy does). --dry-run stops there;
                                                 without --yes no policy is stored. With --yes,
                                                 writes only if the
                                                 policy is still the one read (exit 1, nothing
                                                 written, if it changed), then prints the new
                                                 digest and record and the builds a removed trust
                                                 made private. A control plane without the dry run
                                                 gets the field-by-field preview alone, with a
                                                 note (admins only)
  mocactl sbx policy edit [--dry-run] [--json]   open the policy in $VISUAL or $EDITOR, then apply
                                                 it as policy apply does, with the digest it read
                                                 (no --yes: the edit is the change). An editor
                                                 that exits non-zero cancels the write. An edit
                                                 that is not a policy, a write refused or changed,
                                                 or a cancel keeps the file and names it.
                                                 --dry-run: the preview only, and the file kept
                                                 with the policy apply --file F --yes that writes
                                                 it (admins only)
  mocactl sbx policy profile set NAME --file PROFILE.json [--dry-run] [--json]
                                                 add or replace one profile, from --file: one
                                                 entry of `sbx policy --json`'s "profiles". A new
                                                 or wider profile needs an admin named in the
                                                 settings. --dry-run: the preview only
  mocactl sbx policy trust add|remove SHA [--dry-run | --yes] [--json]
                                                 trust a gate record's sha256 (add), or stop
                                                 trusting it (remove). To swap records, add the
                                                 new record first, then remove the old one. remove
                                                 shows the builds that would turn private (the
                                                 control plane's dry run) and writes only with
                                                 --yes; it is refused while a system-wide template
                                                 depends on the record (demote it first). add
                                                 needs an admin named in the settings. --dry-run:
                                                 the preview only
  mocactl sbx policy registry add|remove HOST [--dry-run] [--json]
                                                 allow image registry HOST (<default>: the build
                                                 host's own), or stop allowing it, with its
                                                 repository list. --dry-run: the preview only
  mocactl sbx policy repo add|remove REGISTRY PATH [--dry-run] [--json]
                                                 add PATH (a/b, or a/* for a prefix) to REGISTRY's
                                                 repository list, or remove it. A registry with no
                                                 list allows every repository: the first add
                                                 narrows it to the list; its last entry is not
                                                 removed (use registry remove). --dry-run: the
                                                 preview only
  mocactl sbx policy default-profile NAME [--dry-run] [--json]
                                                 set the default profile: a create or build
                                                 without --profile uses this profile. base
                                                 requires no X rule; a warning says when NAME
                                                 requires none. A default that accepts more than
                                                 the old one needs an admin named in the settings.
                                                 --dry-run: the preview only
  mocactl sbx policy maintenance on|off [--dry-run] [--json]
                                                 the drain switch for restarts: on refuses only
                                                 new sandboxes and activations (503 maintenance);
                                                 running work goes on. sbx policy shows it.
                                                 --dry-run: the preview only
  mocactl sbx hosts [--json]                     per KVM host: its moca version (an agent that
                                                 reports one), active slots, start line, memory
                                                 headroom and floor, idle grace, disk
  mocactl sbx templates create --spec F [--spec F ...] [--id ID] [--image REF] [--profile P]
                               [--visibility private|deployment] [--gate-record F] [--dry-run]
                               [--replicas N [--hosts A,B,...]] [--timeout S] [--json]
                                                 create a template (or a new build of your own) from a
                                                 spec, or from a gate record's template block; --id
                                                 and --image (pinned by digest) default to the
                                                 spec's; --profile: the policy profile it must pass
                                                 (sbx policy; default: the policy's defaultProfile);
                                                 --visibility: a new template's, default deployment
                                                 (a self-attested one must be private: deployment
                                                 is refused);
                                                 --gate-record: F is the image's gate record (one
                                                 --spec, at most 1 MiB), sent byte for byte.
                                                 Several --spec: one create each. --timeout: S
                                                 seconds for all the creates together (default
                                                 3600) to wait for queue slots while your
                                                 buildsQueued quota is full; specs not yet sent
                                                 when it runs out are not sent. An id already
                                                 yours: a new build of it (the same inputs: that
                                                 build, reused).
                                                 --dry-run: reads the policy, then its checks that
                                                 need only the inputs; nothing created.
                                                 --replicas N (1 to 8; one --spec, no --dry-run;
                                                 admins, on a system-wide template, with worker
                                                 tokens on):
                                                 the build as a replica set of N builds of the
                                                 same inputs, each with its own worker and build
                                                 host; --hosts: the template host to build each
                                                 on, in index order (default: the hosts heard
                                                 within 60 s that install workers on the shared
                                                 filesystem, fewest of the template's builds
                                                 first); an index already built is reused, so a
                                                 larger N adds replicas
  mocactl sbx templates build ID --spec F [--image REF] [--profile P] [--gate-record F] [--dry-run]
                               [--replicas N [--hosts A,B,...]] [--timeout S] [--json]
                                                 a new build of your template ID from the spec
                                                 --spec F (--image: default the spec's; --profile:
                                                 the policy profile it must pass; --gate-record:
                                                 the image's gate record; --dry-run: only the
                                                 checks, nothing built; --timeout: up to S seconds
                                                 waiting for a queue slot, default 3600).
                                                 --replicas N [--hosts A,B,...]: as for create;
                                                 the way an admin builds a built-in template
                                                 such as default as replicas, one line per replica
  mocactl sbx templates show ID [--build BUILD] [--json]
                                                 a template, the guest memory and vCPUs of its
                                                 default build (the one mocactl sbx create
                                                 --template ID starts, while it is registered),
                                                 and a table of its builds (status, age,
                                                 readiness, tags, why a build failed; * marks the
                                                 default; a replica's index, and for an admin the
                                                 host that owns it); or, with --build, that one build's row
                                                 (its tags say if it is the default), with its
                                                 spec under --json; BUILD is a build's handle or
                                                 build id, as the table lists them
  mocactl sbx templates follow ID [--build BUILD] [--timeout S] [--json]
                                                 poll a build (--build; default: the newest) until
                                                 registered, failed, rejected or cancelled, saying
                                                 each status, and why while it waits queued (no
                                                 build host, none reported, disk floor, hosts
                                                 busy); exit 0
                                                 only on registered, 1 on any other end, 5 past S
                                                 seconds (--timeout, default 3600), 130 on Ctrl-C
                                                 (the build goes on)
  mocactl sbx templates cancel ID --build BUILD [--json]
                                                 withdraw a queued, building or probing build
                                                 (--build: which one)
  mocactl sbx templates tag ID TAG... --build BUILD [--json]
                                                 move tags onto a registered build (--build) of a
                                                 template you own; sandboxes made earlier keep
                                                 their build
  mocactl sbx templates untag ID TAG [--json]    remove a tag; its build stays (never default)
  mocactl sbx templates edit ID [--visibility private|deployment] [--description TEXT] [--json]
                                                 change who sees it (--visibility: private, only
                                                 you, others' sandboxes already made keep running;
                                                 deployment, everyone; refused for a template with
                                                 a self-attested build), or its description
                                                 (--description)
  mocactl sbx templates activate ID [--build BUILD] [--lease S] [--wait [--timeout S]] [--json]
                                                 take or renew your activation lease on a build (tag
                                                 default, or --build BUILD, its handle or build id;
                                                 --lease: S seconds, 60-86400); a host agent starts
                                                 its worker. --wait: until it is active, saying why
                                                 it waits (queued at N, no slot, memory); --timeout
                                                 default 1800 s, raised from the host's start line
                                                 when queued (at most 4 h); exit 5 on a timeout;
                                                 exit 1 at once if its worker is not installed or
                                                 failed to start
  mocactl sbx templates deactivate ID [--stop-now] [--all] [--json]
                                                 release your leases on a template; with none left,
                                                 its worker drains and stops (after the host's idle
                                                 grace, if it has one; --stop-now skips the grace).
                                                 --all: everyone's leases on it (its owner, or an
                                                 admin); the owner's memory allowance is freed once
                                                 its worker stops
  mocactl sbx templates retire ID [--build BUILD] [--reason TEXT] [--wait [--timeout S]] [--json]
                                                 retire a template you own (every build), or one
                                                 build: never served again, refused while a sandbox
                                                 runs on it, not undone (a new build is the way
                                                 back). --reason: kept in its record (not with
                                                 --build). --wait: until its worker has stopped
                                                 and every host has removed it (--timeout, default
                                                 900 s; exit 5 on a timeout), at once for a build no
                                                 host holds, or one whose worker a build neither
                                                 retired nor rejected uses

admins only:
  mocactl sbx templates transfer ID SUBJECT [--json]
                                                 make SUBJECT (github:<id> or oidc:<sub>) its owner
                                                 (admins only)
  mocactl sbx templates promote ID [--demote] [--json]
                                                 make a shareable template system-wide (its builds
                                                 charged to nobody, a new build not gated by its
                                                 owner's allowance), or, with --demote, personal
                                                 again; its owner keeps every owner action (admins
                                                 only)
  mocactl sbx templates owners [--enable] [--json]
                                                 who owns templates: per owner, each template with
                                                 a registered default build (id:kind:costMib), the
                                                 memory allowance that activates all their
                                                 personal ones, and the one they have. --enable:
                                                 for each owner with no override who needs any and
                                                 whose allowance does not cover it, an override at
                                                 that allowance (the default's other counters),
                                                 written only if still none: prints old -> new;
                                                 the others go on after a failed one; exit 1 if
                                                 one was not written (admins only)
  mocactl sbx templates quota TARGET [--templates N] [--builds-queued N] [--active N] [--owned N] [--memory-mib N] [--sandboxes N] [--json]
  mocactl sbx templates quota TARGET --clear [--json]
                                                 set a subject's template quotas (--templates: the
                                                 templates it owns with a build registered or on
                                                 its way; --builds-queued: its builds queued,
                                                 building or probing at once; --active: the
                                                 templates it holds active at once) (TARGET
                                                 github:<numeric id> or oidc:<provider sub>, or
                                                 test:<n> with test users) or the default (TARGET
                                                 default); --clear removes a
                                                 subject's override (admins only). --owned: the
                                                 template ids it may own in any status.
                                                 --memory-mib: the memory its personal templates'
                                                 active builds may hold (0: it may not make
                                                 templates). --sandboxes: the live sandboxes it
                                                 may hold at once, at most the deployment's
                                                 per-user cap (sandbox.maxPerSubject); 0 allows no
                                                 live sandbox, and unset falls to the default or
                                                 the setting. One flag is
                                                 enough: a counter left out keeps the target's (a
                                                 new override copies the default's templates,
                                                 builds-queued and active; to return one
                                                 subject's owned, memory-mib or sandboxes to the
                                                 default, --clear, then set the quota again).
                                                 Reads, then writes only if unchanged since the
                                                 read: prints old -> new; exit 1, nothing written,
                                                 if another admin changed it in between
  mocactl sbx admin settings [--json]            the settings the control plane runs with: per
                                                 setting its value (a token, key or CA only as set
                                                 or unset), its source (env:NAME, default,
                                                 policy:FIELD, host-report:HOST, no-report:HOST
                                                 for a host that never reported), who may change
                                                 it and how, after the control plane's version
                                                 (admins only; a read, changes nothing); then the
                                                 answering replica's heap limit and use and its
                                                 cgroup's memory limit and charge (page cache
                                                 included, not the RSS), in MiB
  mocactl sbx admin subjects [--json]            every enrolled subject and its roles (admins only)
  mocactl sbx admin subjects enroll|unenroll SUBJECT [--json]
                                                 enroll SUBJECT (github:<id> or oidc:<sub>) or unenroll
                                                 one enrolled through the API (the settings' lists
                                                 stay; an admin named in the settings only)
  mocactl sbx admin subjects grant SUBJECT [--until DURATION|EPOCH] [--json]
  mocactl sbx admin subjects revoke SUBJECT [--json]
                                                 grant or revoke the admin role; --until (e.g. 30m, 2h,
                                                 1d, or epoch seconds; at most 365 days ahead) makes it
                                                 lapse by itself (each
                                                 change prints old -> new, and fails if the value
                                                 changed between its read and its write)
  mocactl sbx admin failover [--host H] [--json] crash takeover and drains, as the sweep would
                                                 decide now on the answering replica: per host its
                                                 last report, shared root, whether it is lost, its
                                                 fence terms (missing ones named), its drain and
                                                 the builds it owns; per build its owner and epoch,
                                                 its state (owned, orphaned, stuck, draining, held,
                                                 malformed, undecided), the wait left and why;
                                                 then the replica sets (COLOCATED: two on one
                                                 host), the admins' moves (TO is provisional:
                                                 the release decides it) and the migrations.
                                                 --host: that host and its builds only (admins
                                                 only; a read, changes nothing)
  mocactl sbx admin drain HOST [--grace S] [--reason TEXT] [--json]
                                                 drain HOST for maintenance: no new build is placed
                                                 there, and each build it owns moves to another
                                                 host as soon as one can take it (a build none can
                                                 take keeps running there; admin failover says
                                                 why). --grace: how long a draining worker lets
                                                 the commands in flight finish, 0 to 3600 s
                                                 (default 300; a worker already asked keeps its
                                                 first grace). --reason: the operator's words,
                                                 kept with the drain. Any admin
  mocactl sbx admin undrain HOST [--json]        HOST takes new builds again (builds already moved
                                                 stay); an admin named in the settings only
  mocactl sbx admin migrate WORKER [--to BUILD] [--host HOST] [--grace S] [--yes]
                               [--wait [--timeout S]] [--json]
                                                 migrate a declared worker's sandboxes to a store
                                                 build on its host (--to: that build's id or
                                                 handle; default: the kept-active replica of the
                                                 worker's template, else of default, whose
                                                 ownership record names that host): its agent
                                                 drains, stops and disables the old worker, moves
                                                 each workspace into the build's shared root, and
                                                 then each sandbox's record names the build; its
                                                 sandboxes wait (503 migrating) meanwhile. --host:
                                                 the host of a stopped worker. --grace: for the
                                                 commands in flight, 0 to 3600 s (default 60).
                                                 Without --yes, what it would do, and nothing
                                                 changed. --wait: follow it to done (exit 0),
                                                 failed (exit 1, the old worker serves again) or
                                                 --timeout S (default 2400; exit 5, it goes on);
                                                 with --json, one document at the end. Any admin
  mocactl sbx admin migrate WORKER --undo [--yes] [--wait [--timeout S]] [--json]
                                                 --undo: undo a done migration: the workspaces it
                                                 moved go back to WORKER and their records follow;
                                                 sandboxes made on the build since stay. Without
                                                 --yes, what it would do, and nothing changed.
                                                 Tag default back first if it names the replica.
                                                 --wait: follow it to undone (exit 0) or an undo
                                                 ended early (exit 1), up to --timeout S
  mocactl sbx admin migrate WORKER --cancel [--yes] [--json]
                                                 --cancel: a migration or an undo, before its
                                                 files are reported moved: its agent moves back
                                                 what it moved. Without --yes, what it would do
  mocactl sbx admin migrate WORKER --abandon [--moved-back K1,K2] [--yes] [--json]
                                                 --abandon: a migration or an undo whose host is
                                                 lost for good (silent past 60 s), ended without
                                                 its agent; its sandboxes stop waiting, and the
                                                 records stay as they are. --moved-back: an
                                                 undo's keys found moved back (a .moved-<key>
                                                 mark in the target's shared root). Without
                                                 --yes, what it would do and the keys to check
  mocactl sbx admin migrations [--json]          every migration: its host, target, state,
                                                 attempt, keys moved and why it failed
  mocactl sbx admin move BUILD [--to HOST] [--grace S] [--yes] [--json]
                                                 move one build off its owner, as a drain of its
                                                 worker: its commands in flight get --grace (0 to
                                                 3600 s, default 60), its open leases end
                                                 host_drained, and it moves to --to HOST, or the
                                                 best target, as its release decides (provisional
                                                 until then); restores a co-located replica set's
                                                 spread. Without --yes, what it would do, and
                                                 nothing asked. Any admin
  mocactl sbx admin move BUILD --cancel [--yes] [--json]
                                                 --cancel: the move goes, and its worker runs on
                                                 where it is. Without --yes, what it would do
  mocactl sbx admin clear-copy ID --build BUILD --host HOST [--yes] [--json]
                                                 clear --host HOST's sticky incompatible copy of
                                                 --build BUILD of template ID (after fixing the
                                                 host: its egress CA, kernel or firmware): the
                                                 copy is listed to HOST again, and HOST is a move
                                                 target once its probe passes. Without --yes,
                                                 what it would do. Any admin
--record F (every command that calls the API but token, auth token, login, logout and
credentials): one NDJSON line per HTTP attempt appended to F (0600), with no token, host or free
text in it.
MOCACTL_DEBUG=http (every command): each HTTP call's method, URL, status and time on stderr, with
no header or body; stdout (--json too) is unchanged. A call made again within one command ends in
[try N], counted per run: the same command run twice starts again at 1.
Every command's sandbox commands are also recorded in the flight recorder,
<state dir>/sbx/<id>.log (0600): one line per attempt (req_id, start, ms, exit, outcome, the
output byte counts, a failure's gRPC status and wire code; never the command or its output), per
tool call for `sbx mcp`. MOCACTL_SBX_RUN_ID (optional) labels them.
--json: print the result as JSON on stdout, for a script.
SANDBOX (or --sandbox SANDBOX) is a sandbox's id or its name (create's or up's --name; a name
that looks like an id is taken as one), and defaults to the sandbox in the nearest .sbx/sandbox.json. The control plane
comes from --control-plane-url, MOCACTL_SBX_URL, the bound sandbox's, the one remembered at
login, or the login's own (a login minted by an operator). `up` skips the bound sandbox's, and
rebinds, when this machine has a login for the remembered (or login's) one and none for it. The
login is kept apart from `mocactl login`'s, so both can be active at once.
exit: 0 ok, 1 failed, 2 usage, 3 log in first, 4 control plane unreachable, 5 a wait timed out,
130 interrupted (Ctrl-C)
```

<!-- END GENERATED: mocactl sbx --help -->
