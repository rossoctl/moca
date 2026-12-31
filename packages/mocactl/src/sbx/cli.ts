import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { randomUUID } from 'node:crypto';
import {
  CALL_ID_RE,
  LEASE_HINT_KINDS,
  MAX_STDIN_BYTES,
  q,
  type LeaseHintKindName,
  WORKSPACE,
  type SandboxModeName,
} from '@moca/sandbox-client';
import {
  loadAuth,
  loadConfig,
  normalizeUrl,
  resolvePaths,
  sameControlPlane,
  storedLoginUrl,
  type Paths,
  type TuiConfig,
} from '../config.js';
import { sanitizeRemote } from '../core/sanitize.js';
import type { Io, LoginHelpers } from '../headless.js';
import { buildRuntime, ensureRuntimeAuth, type Runtime } from '../runtime.js';
import { parseLifetime } from './lifetime.js';
import { SandboxApiClient, type SbxQuota, type SbxSandboxCreate } from './api.js';
import {
  cmdCreate,
  cmdEditTemplate,
  cmdEgress,
  cmdEnv,
  cmdLogin,
  cmdLoginTestUser,
  cmdLogout,
  cmdAuthToken,
  cmdLs,
  cmdOwners,
  cmdRm,
  cmdSetQuota,
  cmdSubjectChange,
  cmdAdminSettings,
  cmdSubjects,
  cmdTagTemplate,
  cmdTemplates,
  cmdToken,
  cmdTransferTemplate,
  cmdUntagTemplate,
  failRefresh,
  resolveSandboxName,
  SANDBOX_NAME_RE,
  SBX_EXIT,
  type SbxCtx,
} from './commands.js';
import { cmdAdminDrain, cmdAdminFailover, cmdAdminUndrain } from './admin-failover.js';
import {
  cmdAdminClearCopy,
  cmdAdminMigrate,
  cmdAdminMigrateCancel,
  cmdAdminMigrateAbandon,
  cmdAdminMigrations,
  cmdAdminMove,
  cmdAdminMoveCancel,
  cmdAdminUndo,
  MIGRATE_WAIT_S,
} from './admin-migrate.js';
import { cmdDoctor, installedClaudeVersion } from './doctor.js';
import { type ExecFactory } from './exec.js';
import { cmdCodex, type CodexDeps } from './codex.js';
import { cmdClaude, type ClaudeDeps } from './claude.js';
import {
  addCredential,
  addProblem,
  deleteCredential,
  grantCredential,
  listCredentials,
  listPresets,
  revokeCredential,
  scopeAllCredential,
} from './credentials.js';
import {
  resolveTarget,
  targetGiven,
  type ResolvedTarget,
  type TargetFlags,
} from './credential-target.js';
import {
  busyRetries,
  cmdMcp,
  cmdPut,
  cmdRun,
  parseTimeout,
  workspacePath,
  type OnTerminate,
  type PutFile,
  type RunRetry,
} from './run.js';
import {
  agentName,
  bounded,
  HINT_BUDGET_MS,
  hintSessions,
  lostText,
  monotonicUs,
  pickSession,
  realProbe,
  realProcOf,
  recordHint,
  sendHint,
  SESSION_ID_RE,
  type HintSessionRecord,
  type ProcessProbe,
  type ProcOf,
} from './hint.js';
import { leaseHintsEnv, readImages } from './mcp.js';
import { cmdHook, type HookDeps } from './hook.js';
import { PushError, repoRoot, type PullSelection } from './push.js';
import {
  findSandboxFile,
  readBinding,
  readBindingFile,
  readBoundSandbox,
  SANDBOX_ID_RE,
} from './state.js';
import {
  checkBeforeRm,
  cmdPull,
  cmdPush,
  cmdStatus,
  cmdUp,
  DEFAULT_TEMPLATE,
  pullSelection,
  unbind,
} from './sync.js';
import { type AgentopExec } from './agentop.js';
import { openCallRecord, type CallRecorder } from './call-record.js';
import {
  cmdActivate,
  cmdApplyPolicy,
  cmdCancelBuild,
  cmdCreateTemplates,
  cmdDeactivate,
  cmdDryRun,
  cmdEditPolicy,
  cmdFollowTemplate,
  cmdHosts,
  cmdPolicy,
  cmdPolicyVerb,
  cmdPromote,
  cmdQuota,
  cmdRetire,
  cmdSettings,
  cmdShowTemplate,
  parsePolicyVerb,
  POLICY_SUBS,
  readCreateInputs,
  readPolicyFile,
  readProfileFile,
  type PolicyVerb,
  type SbxPolicyProfile,
} from './templates.js';
import { editorArgv, editorCommand } from '../os.js';
import { cortexMode } from './agent-config.js';
import { commandUsage, typedWords } from '../core/usage.js';
import { isModeName, MODE_NAMES, modeRank, UPGRADE_NEEDS_TTY } from './mode.js';
import { cmdGet, cmdMode, cmdReset } from './lease-commands.js';
import { cmdProc, parseProcArgs, PROC_FLAG_OWNER, type ProcArgs } from './proc.js';
import { LABEL_KEY_RE, parseLabelPairs } from './credential-scope.js';

/**
 * What an sbx sandbox is, before the usage on `--help` and a bare `mocactl sbx` (#599): the plain
 * `mocactl harness` session's tools also run in "a sandbox", but one these commands never see, so a new
 * user needs the distinction before the command list. It defines the sandbox itself (made from a
 * template; no repository needed: `create`, then `run` and `put` by ID), then `up` as the
 * common way in, and says what the commands really do: `up`
 * and `push` copy the working tree once each (nothing syncs by itself), `up` writes the agent
 * configuration, and the agent's edits come back only through `pull`. Bob has no deny list, so its
 * local tools are said to stay. Not printed after a usage error, where it would only bury the error.
 */
export const SBX_ABOUT = `An sbx sandbox is a workspace on the sandbox service, made from a template, where your coding
agent's commands run in isolated VMs. In a git repository, \`mocactl sbx up\` creates or reuses one,
copies the working tree into its /workspace and points Claude Code, OpenCode, IBM Bob and Pi, in
this repository, at the sandbox's tools: their reads, edits and commands then run in the sandbox
service's VMs, not on this machine (Bob's local tools stay available: it has no deny list). Your
source files stay as they are, apart from the agent configuration \`up\` adds. The copy is not kept
in sync: \`mocactl sbx push\` sends later local edits, and \`mocactl sbx pull --apply\` applies the
agent's edits here as a patch. /workspace is kept between commands; the sandbox ends after a period
without use (7 days by default). Without a repository, \`mocactl sbx create\` makes one (from the
default template, or \`--template ID\`), and \`run\` and \`put\` use it by ID; \`proc\` needs one
made with \`--mode lease+processes\`. (A \`mocactl harness\` session's tools run in a sandbox of
moca's own server, SH_CONTROL_PLANE_URL: these commands do not see it.)`;

/**
 * The commands, grouped, each group in the order a user reaches for them (#599): the everyday
 * workflow first, from login to rm and logout, then the by-hand, credential, template and admin
 * commands.
 *
 * `credentials add` names its flag `--sandbox S`, not `SANDBOX`: the latter makes the generated help
 * add "defaults to .sbx/sandbox.json", which is wrong for a credential target.
 */
export const SBX_USAGE = `usage (the sandbox service):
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
  mocactl sbx credentials presets [--json]       the presets \`add --preset\` knows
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
                                                 \`sbx policy --json\`, edited (its digest is the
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
                                                 entry of \`sbx policy --json\`'s "profiles". A new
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
                                                 --timeout S (default ${MIGRATE_WAIT_S}; exit 5, it goes on);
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
tool call for \`sbx mcp\`. MOCACTL_SBX_RUN_ID (optional) labels them.
--json: print the result as JSON on stdout, for a script.
SANDBOX (or --sandbox SANDBOX) is a sandbox's id or its name (create's or up's --name; a name
that looks like an id is taken as one), and defaults to the sandbox in the nearest .sbx/sandbox.json. The control plane
comes from --control-plane-url, MOCACTL_SBX_URL, the bound sandbox's, the one remembered at
login, or the login's own (a login minted by an operator). \`up\` skips the bound sandbox's, and
rebinds, when this machine has a login for the remembered (or login's) one and none for it. The
login is kept apart from \`mocactl login\`'s, so both can be active at once.
exit: 0 ok, 1 failed, 2 usage, 3 log in first, 4 control plane unreachable, 5 a wait timed out,
130 interrupted (Ctrl-C)`;

/**
 * Each command's one line in the overview (bare `mocactl sbx`, `mocactl sbx --help`): what it
 * does, no flags. The flags and their meaning are `mocactl sbx COMMAND --help`, cut from SBX_USAGE.
 */
const SBX_SUMMARIES: Record<string, string> = {
  login: 'log in',
  up: "create or reuse this repository's sandbox and point your agents at it",
  claude: "run Claude Code on this sandbox's tools",
  codex: "run Codex CLI on this sandbox's tools",
  mcp: 'the stdio MCP server for your agent',
  hint: "report a turn's fact for the sandbox's lease",
  hook: "an agent hook's command: its event as a hint",
  run: 'run a command in /workspace',
  put: 'write a file under /workspace',
  status: 'the files the sandbox has changed since the last pull, and their sizes',
  pull: "the sandbox's changes as a patch, or applied here",
  push: 'send local edits to the sandbox',
  list: 'list your sandboxes',
  doctor: 'check the login, sandbox, agent config and exec',
  rm: 'delete the sandbox and its agent config',
  logout: 'log out',
  create: 'create a sandbox from a template',
  get: "a sandbox's name, state, times, mode and lease",
  mode: "change a sandbox's mode",
  reset: "end a sandbox's lease",
  proc: 'start, list, read the logs of and stop tracked processes',
  token: 'print a sandbox token',
  auth: "print the sbx login's API token",
  env: 'shell exports for a direct sandbox/v1 client',
  egress: 'what a sandbox reached through its egress proxy',
  credentials: 'list, add, scope or delete them',
  templates: 'list, create, build and manage templates',
  quota: 'your template quotas and live-sandbox cap',
  settings: 'the settings that apply to you, and who changes each',
  policy: "the deployment's template policy, and an admin's write of it",
  hosts: 'per KVM host: slots, memory, disk',
  admin: 'settings, subjects, the admin role; failover, drains, migrations',
};

/** SBX_USAGE's note on where the control plane comes from, for `login --help` and `logout --help`. */
const SBX_CONTROL_PLANE_NOTE = `The control plane comes from --control-plane-url, MOCACTL_SBX_URL, the bound sandbox's, the one
remembered at login, or the login's own (a login minted by an operator). The login is kept apart
from \`mocactl login\`'s, so both can be active at once.`;

/** Where the overview's descriptions start. */
const SBX_SUMMARY_COLUMN = 30;

/**
 * SBX_USAGE's groups, in its order, with one line per command (SBX_SUMMARIES) instead of every
 * form and flag. The admins' `templates transfer` and `quota` are in the templates line, so a
 * group left with no command of its own (none today) is dropped.
 */
function sbxOverview(): string {
  const head = '  mocactl sbx ';
  const out: string[] = ['usage (the sandbox service):'];
  const emitted = new Set<string>();
  let heading: string | undefined;
  for (const line of SBX_USAGE.split('\n').slice(1)) {
    if (line.startsWith(head)) {
      const word = /^[a-z][a-z+|-]*/.exec(line.slice(head.length))?.[0] ?? '';
      if (emitted.has(word)) continue;
      emitted.add(word);
      if (heading !== undefined) {
        if (out.length > 1) out.push('');
        out.push(heading);
        heading = undefined;
      }
      out.push(`${head}${word}`.padEnd(SBX_SUMMARY_COLUMN) + (SBX_SUMMARIES[word] ?? ''));
    } else if (line.endsWith(':') && !line.startsWith(' ')) {
      heading = line;
    } else if (!line.startsWith(' ') && line !== '') {
      break;
    }
  }
  out.push(
    '',
    'MOCACTL_DEBUG=http prints each HTTP call a command makes to stderr (method, URL, status, time).',
    "Run `mocactl sbx COMMAND --help` for a command's flags and details.",
  );
  return out.join('\n');
}

/** The commands SBX_OVERVIEW lists, in its order. */
export const SBX_COMMANDS = (): string[] =>
  [...SBX_OVERVIEW.matchAll(/^ {2}mocactl sbx (\S+)/gm)].map((m) => m[1]!);

/** `mocactl sbx` and `mocactl sbx --help`: every command, one line each, in SBX_USAGE's groups. */
export const SBX_OVERVIEW = sbxOverview();

/**
 * `mocactl sbx COMMAND [SUB...] --help`: that command's entries (commandUsage), then the notes that
 * apply to them. Undefined for a command with no entry, which then gets the whole usage. A usage
 * error (`forError`) leaves out the exit codes: the user just saw which one they got.
 */
function sbxCommandUsage(words: string[], opts: { forError?: boolean } = {}): string | undefined {
  const body = commandUsage(SBX_USAGE, '  mocactl sbx ', words);
  if (body === undefined) return undefined;
  const notes = [
    // A sandbox (`[SANDBOX]`, `--sandbox SANDBOX`), not `--id ID` or `--preset ID`.
    /\[SANDBOX\]|--sandbox SANDBOX/.test(body)
      ? "SANDBOX (or --sandbox SANDBOX) is a sandbox's id or its name, matched among your live\n" +
        'sandboxes, and defaults to the sandbox in the nearest .sbx/sandbox.json.'
      : undefined,
    /--json\b/.test(body) ? '--json: print the result as JSON on stdout, for a script.' : undefined,
    words[0] !== undefined && !NO_RECORD.has(words[0])
      ? '--record F: append one NDJSON line per HTTP attempt to F (0600), with no token, host or\n' +
        'free text in it.'
      : undefined,
    opts.forError
      ? undefined
      : 'MOCACTL_DEBUG=http: print each HTTP call (method, URL, status, time) to stderr.',
    ['login', 'logout', 'auth'].includes(words[0]!) ? SBX_CONTROL_PLANE_NOTE : undefined,
    words[0] === 'policy' && words[1] !== undefined && words[1] !== 'apply'
      ? "A policy write reads the policy, prints what changes and the control plane's dry run, then\n" +
        'writes only if the policy is still the one read (exit 1, nothing written, if it changed).\n' +
        'The preview writes nothing. Admins only.'
      : undefined,
    opts.forError
      ? undefined
      : 'exit codes: 0 ok, 1 failed, 2 usage error, 3 not logged in, 4 control plane unreachable,\n' +
        '5 a wait timed out, 130 stopped by Ctrl-C',
    'Run `mocactl sbx --help` for the list of all commands.',
  ].filter((l): l is string => l !== undefined);
  return `usage:\n${body}\n${notes.join('\n')}`;
}

export interface SbxDeps {
  signal?: AbortSignal;
  home?: string;
  fetchImpl?: typeof fetch;
  cwd?: string;
  /** Whether stdin is a terminal: `run` with no command then refuses rather than wait on it. */
  stdinIsTTY?: boolean;
  /** Whether stdout is a terminal: `proc logs` then removes control sequences (unless --raw). */
  stdoutIsTTY?: boolean;
  /** All of stdin as text: `run`'s script. */
  readStdin?: () => Promise<string>;
  /** All of stdin, byte for byte: `put`'s content. */
  readStdinBytes?: (limit?: number) => Promise<Buffer>;
  /** The most one of `put --fromfile`'s Execs carries (default MAX_STDIN_BYTES; tests make it small). */
  putPartBytes?: number;
  /** The gRPC connection (tests pass a fake). */
  execFactory?: ExecFactory;
  /**
   * The template commands' and `token --renew-every`'s waits, and `run`'s wait between tries
   * after a refusal before start (default: the runtime's sleep).
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** `run`'s jitter, 0 to 1 (default Math.random). */
  random?: () => number;
  /** The template commands' and `--record`'s clock, epoch ms (default: the runtime's). */
  now?: () => number;
  /** `doctor`'s `claude --version` (default: asked of the `claude` on PATH). */
  claudeVersion?: () => Promise<string | undefined> | string | undefined;
  /** `doctor`'s `pi --version` (default: asked of the `pi` on PATH). */
  piVersion?: () => Promise<string | undefined> | string | undefined;
  /** Cortex's agentop, for `up --cortex` and `doctor` in Cortex mode (default: the one on PATH). */
  agentop?: AgentopExec;
  /** `mcp`'s transport (default stdio). */
  mcpTransport?: Transport;
  /** `codex`'s child process (default: the `codex` on PATH). */
  codex?: CodexDeps;
  /** `claude`'s child process (default: the `claude` on PATH). */
  claude?: ClaudeDeps;
  /** `login`'s clipboard and browser; absent when nobody is at this machine's screen. */
  loginHelpers?: LoginHelpers;
  /**
   * `policy edit`'s editor: opens the file and answers its exit status when it closes (default:
   * $VISUAL or $EDITOR, policyEditor).
   */
  editor?: (file: string) => Promise<number> | number;
  /** `mcp`'s SIGTERM (default: the process's). */
  onTerminate?: OnTerminate;
  /** Whether a session record's process runs, and its start time (default: `ps`). */
  probe?: ProcessProbe;
  /** A process's current parent, for `hint --agent-pid` (default: `/proc` or `ps`). */
  procOf?: ProcOf;
  /** The host's monotonic clock in µs: a hint's `seq` (default process.hrtime). */
  monotonicUs?: () => bigint;
  /** `hint`'s whole budget (default HINT_BUDGET_MS from its start); tests abort their own. */
  hintBudget?: () => AbortSignal;
  /** Told when `hint` returns with a request still pending (its budget ran out): exit at once. */
  leftPending?: () => void;
  // `hook`'s three: see `HookDeps`.
  agentPid?: HookDeps['agentPid'];
  spawnHint?: HookDeps['spawnHint'];
  stdinBudget?: HookDeps['stdinBudget'];
  /** `mcp`'s bound on its shutdown `session-end` (default 2 s); tests only. */
  mcpSessionEndMs?: number;
}

/** The root of the nearest binding up from `cwd` (where `.sbx/` is), if any. */
function bindingRoot(cwd: string): string | undefined {
  const f = findSandboxFile(cwd);
  return f ? dirname(dirname(f)) : undefined;
}

/**
 * `policy edit`'s editor: $VISUAL or $EDITOR, run as mocactl's other edits run it (no shell:
 * editorArgv), but answering its exit status, so a non-zero exit (vim's `:cq`) cancels the write.
 * Only here: the shared runEditor (os.ts) leaves an exit status alone for the prompt and the
 * transcript export. An editor that cannot start, or is killed, throws.
 */
function policyEditor(env: NodeJS.ProcessEnv, file: string): number {
  const editor = editorCommand(env);
  const [cmd, ...args] = editorArgv(editor);
  const r = spawnSync(cmd!, [...args, file], { stdio: 'inherit' });
  if (r.error) throw new Error(`could not start editor "${editor}": ${r.error.message}`);
  if (r.signal) throw new Error(`editor "${editor}" was killed by signal ${r.signal}`);
  return r.status ?? 1;
}

function resolveSbxUrl(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  config: TuiConfig,
  login?: string,
): string | undefined {
  return normalizeUrl(flag || env.MOCACTL_SBX_URL || config.sbxControlPlaneUrl || login);
}

/**
 * The control plane the sandbox-service login itself names (`sbx-auth.json`'s `controlPlaneUrl`):
 * the last fallback, for a login file present without `sbx login`'s config.json entry (one copied
 * from another machine, say), since `sbx login` also remembers its URL in config.json.
 */
function loginControlPlaneUrl(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const u = storedLoginUrl(sbxPaths(resolvePaths(env, home)).authFile);
  return u && /^https?:\/\//.test(u) ? u : undefined;
}

/**
 * The control plane `up` uses instead of the binding's `boundUrl`: the one it would use without a
 * binding, when this machine has a login for it and none for `boundUrl`. Undefined otherwise, and
 * when the flag or MOCACTL_SBX_URL decides.
 */
function upFallbackUrl(
  boundUrl: string | undefined,
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): string | undefined {
  if (!boundUrl || flag || env.MOCACTL_SBX_URL) return undefined;
  const paths = resolvePaths(env, home);
  const url = resolveSbxUrl(
    undefined,
    env,
    loadConfig(paths).config,
    loginControlPlaneUrl(env, home),
  );
  const auth = sbxPaths(paths);
  return url && !loadAuth(auth, boundUrl) && loadAuth(auth, url) ? url : undefined;
}

/**
 * The sandbox control plane a bare `mocactl sbx` command would use, away from any bound sandbox:
 * MOCACTL_SBX_URL, then the one `sbx login` remembered, then the login file's own. `--version`
 * reports it.
 */
export function defaultSbxUrl(
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
): string | undefined {
  return resolveSbxUrl(
    undefined,
    env,
    loadConfig(resolvePaths(env, home)).config,
    loginControlPlaneUrl(env, home),
  );
}

/** Where resolveSbxUrl's answer came from, by the same precedence (and the same `||`). */
function sbxUrlSource(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  config: TuiConfig,
  login?: string,
): 'flag' | 'env' | 'config' | 'login' | undefined {
  if (flag) return 'flag';
  if (env.MOCACTL_SBX_URL) return 'env';
  if (config.sbxControlPlaneUrl) return 'config';
  return login ? 'login' : undefined;
}

/**
 * mocactl's paths with the login moved to `sbx-auth.json` beside `auth.json`. auth.json holds ONE
 * login, so sharing it would make `mocactl sbx login` log the user out of MOCA; a file of its own
 * also gives the sbx login its own refresh lock (`authLockPath`).
 */
export function sbxPaths(paths: Paths): Paths {
  return { ...paths, authFile: join(paths.configDir, 'sbx-auth.json') };
}

/**
 * A runtime on the SANDBOX control plane: its own URL, its own login file, and no harness (neither
 * SH_HARNESS_URL nor config.harnessUrl is read). Its control-plane client IS the SandboxApiClient,
 * so the runtime's refresh-and-retry wiring (and `rt.lastRefreshFailure`) covers every sbx call.
 */
export function openSbxRuntime(
  url: string,
  env: NodeJS.ProcessEnv,
  deps: SbxDeps,
): { rt: Runtime; api: SandboxApiClient } {
  let api: SandboxApiClient | undefined;
  const rt = buildRuntime({ controlPlaneUrl: url }, env, deps.home, deps.fetchImpl, {
    paths: sbxPaths,
    harness: false,
    client: (...a) => (api = new SandboxApiClient(...a)),
  });
  // `url` is never empty here, so the runtime always built its client through the factory.
  return { rt, api: api! };
}

/** `run`'s and `put`'s retry after a refusal before start. */
function runRetry(env: NodeJS.ProcessEnv, deps: SbxDeps, ctx: SbxCtx): RunRetry {
  return {
    retries: busyRetries(env),
    sleep: deps.sleep ?? ctx.rt.sleep,
    ...(deps.random ? { random: deps.random } : {}),
  };
}

/**
 * The sandbox runtime and client, logged in: or the exit code to stop with. A refresh the control
 * plane refused for a reason of its own (a 403 `not_enrolled` for a user removed since login) is a
 * failure with its message; only a network failure is "unreachable".
 */
export async function openSbx(
  flags: { controlPlaneUrl?: string },
  env: NodeJS.ProcessEnv,
  io: Io,
  deps: SbxDeps,
  opts: {
    login?: boolean;
    /** Where a `flags.controlPlaneUrl` came from, when not a flag. */ urlFrom?: string;
  } = {},
): Promise<{ rt: Runtime; api: SandboxApiClient; url: string; explicitUrl?: string } | number> {
  const remembered = loadConfig(resolvePaths(env, deps.home ?? homedir())).config;
  const fromLogin = loginControlPlaneUrl(env, deps.home ?? homedir());
  const url = resolveSbxUrl(flags.controlPlaneUrl, env, remembered, fromLogin);
  if (!url) {
    io.err('sbx: no sandbox control plane: pass --control-plane-url URL, or set MOCACTL_SBX_URL');
    return SBX_EXIT.usage;
  }
  const source = sbxUrlSource(flags.controlPlaneUrl, env, remembered, fromLogin);
  const explicitUrl = source === 'config' || source === 'login' ? undefined : url;
  const opened = {
    ...openSbxRuntime(url, env, deps),
    url,
    ...(explicitUrl ? { explicitUrl } : {}),
  };
  const { rt } = opened;
  if (opts.login) return opened;
  const auth = await ensureRuntimeAuth(rt);
  if (auth.kind === 'login_required') {
    // A URL from a flag (or a bound sandbox's) is not what a bare `sbx login` would use: name it.
    const login =
      sbxUrlSource(flags.controlPlaneUrl, env, remembered) === 'flag'
        ? `mocactl sbx login --control-plane-url ${q(sanitizeRemote(url))}`
        : 'mocactl sbx login';
    const where = opts.urlFrom ? ` at ${sanitizeRemote(url)} (from ${opts.urlFrom})` : '';
    // A binding naming another control plane than the one remembered: logging in there would hand
    // it this working tree on the next push. Say so, rather than only nudge a login (#554 review).
    const other =
      opts.urlFrom &&
      remembered.sbxControlPlaneUrl &&
      normalizeUrl(remembered.sbxControlPlaneUrl) !== normalizeUrl(url)
        ? `; that is not the control plane you logged in to (${sanitizeRemote(remembered.sbxControlPlaneUrl)}): log in there only if you trust it, as it would receive this repository's files` +
          (!loadAuth(rt.paths, url) && loadAuth(rt.paths, remembered.sbxControlPlaneUrl)
            ? ', or run `mocactl sbx up` to bind this repository to a sandbox there'
            : '')
        : '';
    io.err(`sbx: not logged in to the sandbox service${where}: run \`${login}\`${other}`);
    return SBX_EXIT.loginRequired;
  }
  if (auth.kind === 'unreachable') return failRefresh(io, auth.error, url);
  return opened;
}

/** The commands with no --json output (R5i): refused with exit 2 rather than ignored. */
const NO_JSON = new Set([
  'login',
  'logout',
  'env',
  'run',
  'put',
  'mcp',
  'claude',
  'codex',
  'up',
  'push',
  'status',
  'pull',
  'mode',
  'reset',
]);
/** The commands that open without the login check: they log in, out, or check it themselves (R7). */
const OWN_LOGIN = new Set(['login', 'logout', 'doctor']);
/**
 * The commands `--record F` is refused on: a token printed on purpose, the login itself, and
 * credentials, whose secrets are the request.
 */
const NO_RECORD = new Set(['token', 'auth', 'login', 'logout', 'credentials']);
/** The `templates` owner's and admin's subcommands (lifecycle spec §5.1-§5.2). */
const TEMPLATE_ADMIN_SUBS = ['tag', 'untag', 'edit', 'transfer', 'promote'];
/** The `templates` subcommands; their arguments are checked one by one in sbxMain (`quota`: one
 * TARGET). */
const TEMPLATE_SUBS = [
  'list',
  'create',
  'build',
  'show',
  'follow',
  'cancel',
  ...TEMPLATE_ADMIN_SUBS,
  'activate',
  'deactivate',
  'retire',
  'quota',
  'owners',
];
/** The `templates` subcommands that take one template ID (`quota`: one TARGET). */
const TEMPLATE_ONE_ID = [
  'build',
  'show',
  'follow',
  'cancel',
  'edit',
  'activate',
  'deactivate',
  'retire',
  'quota',
  'promote',
];
/** The `templates` subcommands that take --build, and those that take --timeout (a wait; activate's
 * and retire's only with --wait). */
const TAKES_BUILD = ['show', 'follow', 'cancel', 'tag', 'activate', 'retire'];
const TAKES_TIMEOUT = ['follow', 'create', 'build', 'activate', 'retire'];
/** The commands that act on one sandbox: `[SANDBOX]` as an argument (or `--sandbox SANDBOX`). */
const TAKES_ID_ARG = new Set(['rm', 'token', 'env', 'get', 'reset', 'egress']);
/** The commands that act on one sandbox through `--sandbox SANDBOX` only. */
const TAKES_SANDBOX_FLAG = new Set([
  'run',
  'put',
  'mcp',
  'claude',
  'codex',
  'push',
  'status',
  'pull',
  'doctor',
  'mode',
  'proc',
  ...TAKES_ID_ARG,
]);
/** The commands that work on the git repository around the current directory. */
const IN_REPO = new Set(['up', 'push', 'pull', 'doctor']);
/** Flags that belong to some commands only: refused elsewhere rather than silently ignored. */
const SYNC_FLAGS: [
  (
    | 'force'
    | 'include-secrets'
    | 'max-push'
    | 'max-file'
    | 'apply'
    | 'out'
    | 'exclude'
    | 'no-agent-config'
    | 'no-move-allow'
    | 'cortex'
    | 'lease-hints'
    | 'no-lease-hints'
    | 'keep-config'
    | 'no-browser'
    | 'test-user'
    | 'renew-every'
    | 'seed'
    | 'mode'
    | 'idle-timeout'
    | 'cache-drop'
    | 'lifetime'
    | 'fromfile'
    | 'session'
  ),
  string[],
][] = [
  ['force', ['push', 'rm']],
  ['seed', ['create']],
  ['mode', ['create']],
  ['idle-timeout', ['create', 'mode']],
  ['cache-drop', ['create', 'mode']],
  ['lifetime', ['create', 'up']],
  ['include-secrets', ['up', 'push']],
  ['max-push', ['up', 'push']],
  ['max-file', ['up', 'push']],
  ['apply', ['pull']],
  ['out', ['pull']],
  ['exclude', ['pull']],
  ['no-agent-config', ['up']],
  ['no-move-allow', ['up']],
  ['cortex', ['up']],
  ['lease-hints', ['up']],
  ['no-lease-hints', ['up']],
  ['keep-config', ['rm']],
  ['no-browser', ['login']],
  ['test-user', ['login']],
  ['renew-every', ['token']],
  ['fromfile', ['put']],
  ['session', ['hint']],
];

/** A whole number of seconds, at least 1, for `flag`; null (after saying why) when malformed. */
function wholeSeconds(io: Io, flag: string, raw: string | undefined): number | undefined | null {
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    io.err(`sbx: --${flag} must be a whole number of seconds, at least 1 (got '${raw}')`);
    return null;
  }
  return n;
}
/** `--max-push` and `--max-file` in MiB: up to 4 GiB, far above what a push should ever be. */
const MAX_LIMIT_MIB = 4096;

const mib = (n: number) => `${(n / (1024 * 1024)).toFixed(n % (1024 * 1024) ? 1 : 0)} MiB`;

/**
 * `--idle-timeout S` and `--cache-drop S`: a whole number of seconds, at least 1 (the control plane
 * holds the range, 30 to its ceiling). Undefined when absent; null, after saying why, when malformed.
 */
function parseLeaseSeconds(
  io: Io,
  flag: 'idle-timeout' | 'cache-drop',
  raw: string | undefined,
): number | undefined | null {
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    io.err(`sbx: --${flag} must be a whole number of seconds (got '${sanitizeRemote(raw)}')`);
    return null;
  }
  return n;
}

/**
 * `--lifetime DURATION`: `<n>m`, `<n>h`, `<n>d` or whole seconds; syntax only (the control plane's
 * 400 names the range). Undefined when absent; null, after saying why, when malformed.
 */
function parseLifetimeFlag(io: Io, raw: string | undefined): number | undefined | null {
  if (raw === undefined) return undefined;
  const n = parseLifetime(raw.trim());
  if (n === undefined) {
    io.err(
      `sbx: --lifetime must be a duration such as 36h or 14d, or whole seconds (got '${sanitizeRemote(raw)}')`,
    );
    return null;
  }
  return n;
}

function parseLabels(io: Io, raw: string[]): Record<string, string> | undefined {
  const parsed = parseLabelPairs(raw);
  if (!('refused' in parsed)) return parsed.labels;
  const got = sanitizeRemote(parsed.at);
  io.err(
    parsed.refused === 'malformed'
      ? `sbx: --label must be key=value, got '${got}'`
      : parsed.refused === 'key'
        ? `sbx: --label keys must match ${LABEL_KEY_RE}, got '${got}'`
        : `sbx: --label gives key '${sanitizeRemote(parsed.key!)}' twice`,
  );
  return undefined;
}

export async function sbxMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: Io,
  deps: SbxDeps = {},
): Promise<number> {
  const opened: { recorder?: CallRecorder } = {};
  try {
    return await sbxMainWith(argv, env, io, deps, opened);
  } finally {
    opened.recorder?.close();
  }
}

/** The credential commands' TARGET flags, as `resolveTarget` takes them (#1411). */
export function parseTargetFlags(values: {
  here?: boolean | undefined;
  label?: string[] | undefined;
  sandbox?: string | undefined;
}): TargetFlags {
  return {
    here: values.here === true,
    labels: values.label ?? [],
    ...(values.sandbox !== undefined ? { sandbox: values.sandbox } : {}),
  };
}

/** `mocactl sbx`'s flags: one table, for the parse and for typedWords. */
const SBX_OPTIONS = {
  'control-plane-url': { type: 'string' },
  template: { type: 'string' },
  build: { type: 'string' },
  description: { type: 'string' },
  visibility: { type: 'string' },
  seed: { type: 'boolean' },
  mode: { type: 'string' },
  'idle-timeout': { type: 'string' },
  'cache-drop': { type: 'string' },
  lifetime: { type: 'string' },
  name: { type: 'string' },
  cwd: { type: 'string' },
  tail: { type: 'string' },
  raw: { type: 'boolean' },
  signal: { type: 'string' },
  label: { type: 'string', multiple: true },
  all: { type: 'boolean' },
  mine: { type: 'boolean' },
  owner: { type: 'string' },
  only: { type: 'boolean' },
  'include-deleted': { type: 'boolean' },
  json: { type: 'boolean' },
  ndjson: { type: 'boolean' },
  verify: { type: 'boolean' },
  verbose: { type: 'boolean' },
  sandbox: { type: 'string' },
  here: { type: 'boolean' },
  fromfile: { type: 'string' },
  session: { type: 'string' },
  timeout: { type: 'string' },
  lease: { type: 'string' },
  wait: { type: 'boolean' },
  reason: { type: 'string' },
  templates: { type: 'string' },
  'builds-queued': { type: 'string' },
  active: { type: 'string' },
  owned: { type: 'string' },
  clear: { type: 'boolean' },
  'memory-mib': { type: 'string' },
  sandboxes: { type: 'string' },
  'stop-now': { type: 'boolean' },
  demote: { type: 'boolean' },
  enable: { type: 'boolean' },
  force: { type: 'boolean' },
  'include-secrets': { type: 'boolean' },
  'max-push': { type: 'string' },
  'max-file': { type: 'string' },
  apply: { type: 'boolean' },
  out: { type: 'string', short: 'o' },
  exclude: { type: 'string', multiple: true },
  'no-agent-config': { type: 'boolean' },
  'no-move-allow': { type: 'boolean' },
  cortex: { type: 'boolean' },
  'lease-hints': { type: 'boolean' },
  'no-lease-hints': { type: 'boolean' },
  'keep-config': { type: 'boolean' },
  'no-browser': { type: 'boolean' },
  'test-user': { type: 'string' },
  host: { type: 'string', multiple: true },
  grace: { type: 'string' },
  to: { type: 'string' },
  undo: { type: 'boolean' },
  cancel: { type: 'boolean' },
  abandon: { type: 'boolean' },
  'moved-back': { type: 'string' },
  replicas: { type: 'string' },
  hosts: { type: 'string' },
  kind: { type: 'string' },
  preset: { type: 'string' },
  'renew-every': { type: 'string' },
  record: { type: 'string' },
  spec: { type: 'string', multiple: true },
  id: { type: 'string' },
  image: { type: 'string' },
  profile: { type: 'string' },
  'gate-record': { type: 'string' },
  'dry-run': { type: 'boolean' },
  until: { type: 'string' },
  file: { type: 'string' },
  expect: { type: 'string' },
  yes: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} satisfies ParseArgsConfig['options'];

/** A workspace key, as the worker's checkKey admits it (the control plane's KEY_RE). */
const WORKSPACE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A template host's id (openapi `host` pattern), and a declared worker's (plan 5 D8). */
const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const WORKER_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The most replicas one create makes (the control plane's REPLICAS_MAX). */
const REPLICAS_MAX = 8;

/** The commands whose `ls` subcommand is now `list` (#1183). */
const LS_PARENTS = new Set(['proc', 'templates', 'credentials']);

/**
 * The typed words with `ls`, these listings' first name, read as `list` (#1183): `sbx ls`,
 * `sbx proc ls`, `sbx templates ls` and `sbx credentials ls` keep working, silently, for the
 * scripts and habits that use them, while usage and help name only `list`.
 */
function listForLs(words: string[]): string[] {
  const at = words[0] === 'ls' ? 0 : LS_PARENTS.has(words[0]!) && words[1] === 'ls' ? 1 : -1;
  return at < 0 ? words : [...words.slice(0, at), 'list', ...words.slice(at + 1)];
}

async function sbxMainWith(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: Io,
  deps: SbxDeps,
  record: { recorder?: CallRecorder },
): Promise<number> {
  // A usage error shows the help of the command it is about (sbxCommandUsage), as --help does.
  const words = listForLs(typedWords(argv, SBX_OPTIONS));
  // `hint` is a hook's call: its own parse, so every failure, a usage error included, exits 0.
  if (words[0] === 'hint') return sbxHint(argv, env, io, deps);
  if (words[0] === 'hook') return cmdHook(argv, env, io, deps, sbxCommandUsage(['hook']) ?? '');
  const usage = sbxCommandUsage(words, { forError: true }) ?? SBX_OVERVIEW;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      // `proc start [SANDBOX] -- CMD`: where `--` was tells the sandbox from the command.
      tokens: true,
      options: SBX_OPTIONS,
    });
  } catch (err) {
    io.err(`${(err as Error).message}\n${usage}`);
    return SBX_EXIT.usage;
  }
  const { values } = parsed;
  const positionals = listForLs(parsed.positionals);
  // The positionals after `--` (undefined without one): they are the tail of `positionals`.
  const dash = parsed.tokens.find((t) => t.kind === 'option-terminator');
  const afterDash = dash ? argv.slice(dash.index + 1) : undefined;
  const [command, arg, ...extra] = positionals;
  if (values.help) {
    // `sbx COMMAND --help`: that command's syntax, not every command's (the words before `--`).
    // Bare `sbx --help` opens with what an sbx sandbox is (#599).
    io.out((sbxCommandUsage(words) ?? `${SBX_ABOUT}\n\n${SBX_OVERVIEW}`) + '\n');
    return SBX_EXIT.ok;
  }
  if (!command) {
    io.err(`${SBX_ABOUT}\n\n${usage}`);
    return SBX_EXIT.usage;
  }
  const known = [
    'login',
    'logout',
    'auth',
    'templates',
    'hosts',
    'create',
    'list',
    'rm',
    'token',
    'env',
    'run',
    'put',
    'mcp',
    'claude',
    'codex',
    'up',
    'push',
    'status',
    'pull',
    'doctor',
    'credentials',
    'egress',
    'quota',
    'settings',
    'policy',
    'admin',
    'get',
    'mode',
    'reset',
    'proc',
  ];
  if (!known.includes(command)) {
    io.err(`sbx: unknown command '${command}'\n${usage}`);
    return SBX_EXIT.usage;
  }
  // These print no JSON (login and logout report on stderr, env prints shell exports), so a
  // --json would be silently ignored: refuse it rather than hand a script something it cannot parse.
  if (values.json && NO_JSON.has(command)) {
    io.err(`sbx: ${command} has no --json output\n${usage}`);
    return SBX_EXIT.usage;
  }
  // A credential's TARGET (#1411): --sandbox, --here and --label on add, grant and revoke only.
  // `credentials` is not a TAKES_SANDBOX_FLAG command: it has no binding default, so `list` and an
  // unscoped `add` work outside a repository.
  const targeting = command === 'credentials' && ['add', 'grant', 'revoke'].includes(arg ?? '');
  if (values.sandbox !== undefined && !TAKES_SANDBOX_FLAG.has(command) && !targeting) {
    io.err(
      command === 'credentials'
        ? `sbx: --sandbox only applies to credentials add, grant and revoke\n${usage}`
        : `sbx: --sandbox does not apply to ${command}\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values.here && !targeting) {
    io.err(`sbx: --here only applies to credentials add, grant and revoke\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.label !== undefined && command !== 'create' && !targeting) {
    io.err(`sbx: --label only applies to create and credentials add, grant and revoke\n${usage}`);
    return SBX_EXIT.usage;
  }
  // `policy apply` (#1206) and the targeted verbs (#1393): the policy from --file (one profile for
  // `profile set`), --expect for a bare one, --yes to write what needs it, --dry-run to stop after
  // the control plane's check.
  const policySub = command === 'policy' ? arg : undefined;
  if (policySub !== undefined && !POLICY_SUBS.includes(policySub)) {
    io.err(`sbx: unknown policy command '${sanitizeRemote(policySub)}'\n${usage}`);
    return SBX_EXIT.usage;
  }
  const applying = policySub === 'apply';
  const settingProfile = policySub === 'profile';
  // The writes that preview and wait for --yes: the whole policy, and a trust removal.
  const confirming = applying || (policySub === 'trust' && extra[0] === 'remove');
  if (values.verbose && (command !== 'policy' || policySub !== undefined)) {
    io.err(`sbx: --verbose only applies to policy (not its subcommands)\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.expect !== undefined && !applying) {
    io.err(`sbx: --expect only applies to policy apply\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.file !== undefined && !(applying || settingProfile)) {
    io.err(`sbx: --file only applies to policy apply and policy profile set\n${usage}`);
    return SBX_EXIT.usage;
  }
  // `credentials grant NAME --only` narrows an unscoped credential: it previews, then needs --yes.
  const grantingOnly = command === 'credentials' && arg === 'grant' && values.only === true;
  if (values.only !== undefined && !(command === 'credentials' && arg === 'grant')) {
    io.err(`sbx: --only only applies to credentials grant\n${usage}`);
    return SBX_EXIT.usage;
  }
  // Every plan 5 admin write (a migration's start, undo and cancel, a move and its cancel, a copy
  // clear) previews what it does, and writes only with --yes.
  const adminConfirming =
    command === 'admin' && (arg === 'migrate' || arg === 'move' || arg === 'clear-copy');
  if (values.yes !== undefined && !confirming && !grantingOnly && !adminConfirming) {
    io.err(
      `sbx: --yes only applies to policy apply, policy trust remove and credentials grant --only, and to admin migrate, move and clear-copy\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (applying && values.file === undefined) {
    io.err(`sbx: policy apply needs --file F\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (settingProfile && values.file === undefined) {
    io.err(`sbx: policy profile set needs --file PROFILE.json\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (confirming && values.yes && values['dry-run']) {
    io.err(
      `sbx: policy ${applying ? 'apply' : 'trust remove'} takes --dry-run or --yes, not both\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if ((values.ndjson || values.verify) && command !== 'egress') {
    io.err(`sbx: --ndjson and --verify only apply to egress\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.ndjson && values.json) {
    io.err(`sbx: egress takes --json or --ndjson, not both\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.verify && values.ndjson) {
    io.err(`sbx: egress takes --ndjson or --verify, not both\n${usage}`);
    return SBX_EXIT.usage;
  }
  // `templates SUB`: the template subcommand, for the flags that apply to some of them only.
  const sub = command === 'templates' ? arg : undefined;
  const activating = sub === 'activate';
  const retiring = sub === 'retire';
  // `admin migrate|move|clear-copy` (host failover plan 5): the admin subcommand, for its flags.
  const adminSub = command === 'admin' ? arg : undefined;
  const migrating = adminSub === 'migrate';
  const moving = adminSub === 'move';
  const clearingCopy = adminSub === 'clear-copy';
  // A migration's start or undo waits with --wait; a cancel or an abandon does not.
  const migrateWaits = migrating && !values.cancel && !values.abandon;
  if (
    values.timeout !== undefined &&
    command !== 'run' &&
    !(sub !== undefined && TAKES_TIMEOUT.includes(sub)) &&
    !migrateWaits
  ) {
    io.err(
      `sbx: --timeout only applies to run and templates ${TAKES_TIMEOUT.join(', ')}, and to admin migrate --wait\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values.timeout !== undefined && migrateWaits && !values.wait) {
    io.err(`sbx: --timeout with admin migrate needs --wait\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.undo !== undefined && !migrating) {
    io.err(`sbx: --undo only applies to admin migrate\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.cancel !== undefined && !(migrating || moving)) {
    io.err(`sbx: --cancel only applies to admin migrate and admin move\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.undo && values.cancel) {
    io.err(`sbx: admin migrate takes --undo or --cancel, not both\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.abandon !== undefined && !migrating) {
    io.err(`sbx: --abandon only applies to admin migrate\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.abandon && (values.undo || values.cancel)) {
    io.err(`sbx: admin migrate --abandon takes neither --undo nor --cancel\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values['moved-back'] !== undefined && !values.abandon) {
    io.err(`sbx: --moved-back only applies to admin migrate --abandon\n${usage}`);
    return SBX_EXIT.usage;
  }
  let movedBack: string[] | undefined;
  if (values['moved-back'] !== undefined) {
    movedBack = values['moved-back'].split(',').map((k) => k.trim());
    const bad = movedBack.find((k) => !WORKSPACE_KEY_RE.test(k));
    if (bad !== undefined) {
      io.err(
        `sbx: --moved-back takes workspace keys, comma-separated (got '${sanitizeRemote(bad)}')\n${usage}`,
      );
      return SBX_EXIT.usage;
    }
  }
  // The start's flags: neither an undo, a cancel nor an abandon takes them (the migration names them).
  const starting = (migrating || moving) && !values.undo && !values.cancel && !values.abandon;
  if (values.to !== undefined && !starting) {
    io.err(
      `sbx: --to only applies to admin migrate (not --undo or --cancel) and admin move (not --cancel)\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (moving && values.to !== undefined && !HOST_ID_RE.test(values.to)) {
    io.err(`sbx: --to must be a host id (got '${sanitizeRemote(values.to)}')\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (migrating && values.to !== undefined && !values.to.trim()) {
    io.err(`sbx: --to needs a build id or handle\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (migrating && extra.length === 1 && !WORKER_ID_RE.test(extra[0]!)) {
    io.err(
      `sbx: admin migrate takes a declared worker id (letters, digits and _; got '${sanitizeRemote(extra[0]!)}')\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  // `--replicas N [--hosts A,B,...]` (plan 5 D2, D3): a replica set of one template's builds.
  let replicas: { n: number; hosts?: string[] } | undefined;
  if (
    (values.replicas !== undefined || values.hosts !== undefined) &&
    !(sub === 'create' || sub === 'build')
  ) {
    io.err(
      `sbx: --${values.replicas !== undefined ? 'replicas' : 'hosts'} only applies to templates create and build\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values.hosts !== undefined && values.replicas === undefined) {
    io.err(`sbx: --hosts needs --replicas N (one host per replica)\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.replicas !== undefined) {
    const raw = values.replicas.trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(n) || n < 1 || n > REPLICAS_MAX) {
      io.err(
        `sbx: --replicas must be a whole number, 1 to ${REPLICAS_MAX} (got '${sanitizeRemote(values.replicas)}')\n${usage}`,
      );
      return SBX_EXIT.usage;
    }
    replicas = { n };
    if (values.hosts !== undefined) {
      const hosts = values.hosts.split(',').map((h) => h.trim());
      const bad = hosts.find((h) => !HOST_ID_RE.test(h));
      if (bad !== undefined) {
        io.err(`sbx: --hosts: '${sanitizeRemote(bad)}' is not a host id\n${usage}`);
        return SBX_EXIT.usage;
      }
      const twice = hosts.find((h, i) => hosts.indexOf(h) !== i);
      if (twice !== undefined) {
        io.err(`sbx: --hosts names ${sanitizeRemote(twice)} twice: one host per replica\n${usage}`);
        return SBX_EXIT.usage;
      }
      if (hosts.length !== n) {
        io.err(
          `sbx: --hosts names ${hosts.length} host${hosts.length === 1 ? '' : 's'} for ${n} replicas: one per replica, in index order\n${usage}`,
        );
        return SBX_EXIT.usage;
      }
      replicas.hosts = hosts;
    }
    if ((values.spec?.length ?? 0) > 1) {
      io.err(`sbx: --replicas makes one template's replica set: give one --spec\n${usage}`);
      return SBX_EXIT.usage;
    }
    if (values['dry-run']) {
      io.err(`sbx: --dry-run checks one build's inputs: it takes no --replicas\n${usage}`);
      return SBX_EXIT.usage;
    }
  }
  const createFlag = (['spec', 'image', 'profile', 'gate-record', 'dry-run'] as const).find(
    (f) => values[f] !== undefined,
  );
  if (
    createFlag &&
    !(sub === 'create' || sub === 'build') &&
    !(policySub !== undefined && createFlag === 'dry-run')
  ) {
    io.err(
      `sbx: --${createFlag} only applies to templates create and build` +
        (createFlag === 'dry-run' ? ', and the policy writes' : '') +
        `\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values.timeout !== undefined && (activating || retiring) && !values.wait) {
    io.err(`sbx: --timeout with templates ${sub} needs --wait\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.id !== undefined && sub !== 'create') {
    io.err(`sbx: --id only applies to templates create\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.visibility !== undefined && !(sub === 'create' || sub === 'edit')) {
    io.err(`sbx: --visibility only applies to templates create and edit\n${usage}`);
    return SBX_EXIT.usage;
  }
  if ((sub === 'create' || sub === 'build') && !values.spec?.length) {
    io.err(`sbx: templates ${sub} needs --spec F\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (sub === 'build' && (values.spec?.length ?? 0) > 1) {
    io.err(`sbx: templates build takes one --spec\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.lease !== undefined && !activating) {
    io.err(`sbx: --lease only applies to templates activate\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.wait !== undefined && !(activating || retiring || migrateWaits)) {
    io.err(
      `sbx: --wait only applies to templates activate, templates retire and admin migrate (not --cancel or --abandon)\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  const draining = command === 'admin' && arg === 'drain';
  if (values.reason !== undefined && !retiring && !draining) {
    io.err(`sbx: --reason only applies to templates retire and admin drain\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.reason !== undefined && values.build !== undefined) {
    io.err(
      `sbx: --reason is kept for a whole template's retire; retiring one build (--build) takes none\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  // `templates quota TARGET` (§5.2): any of the counters (one is enough; one left out keeps the
  // target's, self-serve spec §5.1), or --clear.
  const quotaFlags = (
    ['templates', 'builds-queued', 'active', 'owned', 'memory-mib', 'sandboxes', 'clear'] as const
  ).filter((f) => values[f] !== undefined);
  const settingQuota = command === 'templates' && arg === 'quota';
  if (quotaFlags.length > 0 && !settingQuota) {
    io.err(`sbx: --${quotaFlags[0]} only applies to templates quota\n${usage}`);
    return SBX_EXIT.usage;
  }
  let quotaBody: SbxQuota | null | undefined;
  if (settingQuota) {
    if (values.clear) {
      if (quotaFlags.length > 1) {
        io.err(`sbx: --clear takes no other quota flag\n${usage}`);
        return SBX_EXIT.usage;
      }
      if (extra[0] === 'default') {
        io.err(`sbx: the default quota is set, never cleared\n${usage}`);
        return SBX_EXIT.usage;
      }
      quotaBody = null;
    } else {
      if (quotaFlags.length === 0) {
        io.err(
          `sbx: templates quota needs at least one of --templates, --builds-queued, --active, --owned, --memory-mib, --sandboxes, or --clear\n${usage}`,
        );
        return SBX_EXIT.usage;
      }
      const KEYS = {
        templates: 'templates',
        'builds-queued': 'buildsQueued',
        active: 'active',
        owned: 'owned',
        'memory-mib': 'memoryMib',
        sandboxes: 'sandboxes',
      } as const;
      const q: SbxQuota = {};
      for (const [flag, key] of Object.entries(KEYS) as [keyof typeof KEYS, keyof SbxQuota][]) {
        const v = values[flag];
        if (v === undefined) continue;
        if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) {
          io.err(`sbx: --${flag} must be a whole number\n${usage}`);
          return SBX_EXIT.usage;
        }
        q[key] = Number(v);
      }
      quotaBody = q;
    }
  }
  if (values.demote !== undefined && !(command === 'templates' && arg === 'promote')) {
    io.err(`sbx: --demote only applies to templates promote\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.enable !== undefined && !(command === 'templates' && arg === 'owners')) {
    io.err(`sbx: --enable only applies to templates owners\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values['stop-now'] !== undefined && !(command === 'templates' && arg === 'deactivate')) {
    io.err(`sbx: --stop-now only applies to templates deactivate\n${usage}`);
    return SBX_EXIT.usage;
  }
  let leaseSeconds: number | undefined;
  if (values.lease !== undefined) {
    const raw = values.lease.trim();
    leaseSeconds = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 60 || leaseSeconds > 86_400) {
      io.err(`sbx: --lease must be a whole number of seconds, 60 to 86400 (got '${values.lease}')`);
      return SBX_EXIT.usage;
    }
  }
  const flagMisuse = SYNC_FLAGS.find(
    ([flag, cmds]) => values[flag] !== undefined && !cmds.includes(command),
  );
  if (flagMisuse) {
    io.err(`sbx: --${flagMisuse[0]} only applies to ${flagMisuse[1].join(' and ')}\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (
    values.all !== undefined &&
    command !== 'list' &&
    !(command === 'templates' && (arg === 'list' || arg === 'deactivate')) &&
    !(command === 'credentials' && arg === 'scope')
  ) {
    io.err(
      `sbx: --all only applies to list, templates list, templates deactivate and credentials scope\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  const listFlag = (['mine', 'owner'] as const).find((f) => values[f] !== undefined);
  if (listFlag && !(command === 'templates' && arg === 'list')) {
    io.err(`sbx: --${listFlag} only applies to templates list\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.mine !== undefined && values.owner !== undefined) {
    io.err(`sbx: give --mine or --owner, not both\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.owner !== undefined && !values.owner.trim()) {
    io.err(
      `sbx: --owner needs a subject (github:<id> or oidc:<sub>; see mocactl sbx templates owners)\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  const tableFlag = (['mine', 'owner', 'all'] as const).find((f) => values[f] !== undefined);
  if (command === 'templates' && arg === 'list' && values.json && tableFlag) {
    io.err(
      `sbx: --json prints every template the server sends; --${tableFlag} filters the table only\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values['include-deleted'] !== undefined && command !== 'list') {
    io.err(`sbx: --include-deleted only applies to list\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.record !== undefined && NO_RECORD.has(command)) {
    io.err(`sbx: ${command} takes no --record (it would record a secret)\n${usage}`);
    return SBX_EXIT.usage;
  }
  const renewEvery = wholeSeconds(io, 'renew-every', values['renew-every']);
  if (renewEvery === null) return SBX_EXIT.usage;
  if (command === 'credentials' && arg === 'scope' && !values.all) {
    io.err(`sbx: credentials scope needs --all (every sandbox again)\n${usage}`);
    return SBX_EXIT.usage;
  }
  // `admin failover --host H`: one host's view; `--host` is otherwise credentials add's.
  // `--host` is otherwise credentials add's: one host's view, a stopped worker's host, a copy's host.
  const failoverView = command === 'admin' && arg === 'failover';
  const adminHost = failoverView || (migrating && starting) || clearingCopy;
  if (adminHost && (values.host?.length ?? 0) > 1) {
    io.err(`sbx: admin ${arg} takes one --host\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (
    adminHost &&
    !failoverView &&
    values.host !== undefined &&
    !HOST_ID_RE.test(values.host[0]!)
  ) {
    io.err(`sbx: --host must be a host id (got '${sanitizeRemote(values.host[0]!)}')\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (clearingCopy && (values.host === undefined || values.build === undefined)) {
    io.err(`sbx: admin clear-copy needs --build BUILD and --host HOST\n${usage}`);
    return SBX_EXIT.usage;
  }
  const credFlag = (['host', 'kind', 'preset'] as const).find(
    (f) => values[f] !== undefined && !(f === 'host' && adminHost),
  );
  if (credFlag && !(command === 'credentials' && arg === 'add')) {
    io.err(`sbx: --${credFlag} only applies to credentials add\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.grace !== undefined && !(draining || starting)) {
    io.err(
      `sbx: --grace only applies to admin drain, admin migrate (not --undo or --cancel) and admin move (not --cancel)\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  let graceSeconds: number | undefined;
  if (values.grace !== undefined) {
    const raw = values.grace.trim();
    graceSeconds = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(graceSeconds) || graceSeconds > 3600) {
      io.err(
        `sbx: --grace must be whole seconds, 0 to 3600 (got '${sanitizeRemote(values.grace)}')\n${usage}`,
      );
      return SBX_EXIT.usage;
    }
  }
  if (values['no-move-allow'] && values['no-agent-config']) {
    io.err(
      `sbx: --no-move-allow is a choice about the agent configuration, which --no-agent-config does not write\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values['lease-hints'] && values['no-lease-hints']) {
    io.err(`sbx: --lease-hints and --no-lease-hints contradict each other\n${usage}`);
    return SBX_EXIT.usage;
  }
  const hintsFlag = values['lease-hints']
    ? 'lease-hints'
    : values['no-lease-hints']
      ? 'no-lease-hints'
      : undefined;
  if (hintsFlag && values['no-agent-config']) {
    io.err(
      `sbx: --${hintsFlag} is a choice about the agent configuration, which --no-agent-config does not write\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values.cortex && values['no-agent-config']) {
    io.err(
      `sbx: --cortex is a choice about the agent configuration, which --no-agent-config does not write\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (values.template !== undefined && !values.template.trim()) {
    io.err(`sbx: --template needs a template id (see mocactl sbx templates list)\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (
    (values.template !== undefined || (values.name !== undefined && command !== 'proc')) &&
    !['create', 'up'].includes(command)
  ) {
    io.err(`sbx: --template and --name only apply to create and up\n${usage}`);
    return SBX_EXIT.usage;
  }
  const procFlag = (['cwd', 'tail', 'raw', 'signal'] as const).find((f) => values[f] !== undefined);
  if (procFlag && command !== 'proc') {
    io.err(`sbx: --${procFlag} only applies to proc ${PROC_FLAG_OWNER[procFlag]}\n${usage}`);
    return SBX_EXIT.usage;
  }
  // `templates SUB ...` (template lifecycle spec §4), the owner's and admin's actions (§5.1-§5.2,
  // retire among them; quota TARGET: §5.2), and activate and deactivate (§6.3); `templates list`
  // lists the templates.
  if (sub !== undefined && !TEMPLATE_SUBS.includes(sub)) {
    io.err(`sbx: unknown templates command '${sanitizeRemote(sub)}'\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (sub !== undefined && TEMPLATE_ADMIN_SUBS.includes(sub) && extra.some((x) => !x.trim())) {
    io.err(`sbx: templates ${sub} takes no empty argument\n${usage}`);
    return SBX_EXIT.usage;
  }
  if ((sub === 'list' || sub === 'owners') && extra.length > 0) {
    io.err(`sbx: templates ${sub} takes no argument\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (sub === 'create' && extra.length > 0) {
    io.err(`sbx: templates create takes no ID (the spec names it, or --id)\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (
    sub !== undefined &&
    TEMPLATE_ONE_ID.includes(sub) &&
    (extra.length !== 1 || !extra[0]!.trim())
  ) {
    io.err(
      `sbx: templates ${sub} takes one ${sub === 'quota' ? 'TARGET (default or a subject)' : 'template ID'}\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if ((sub === 'untag' || sub === 'transfer') && extra.length !== 2) {
    io.err(
      `sbx: templates ${sub} takes a template ID and ${sub === 'untag' ? 'a TAG' : 'a SUBJECT'}\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (sub === 'tag' && extra.length < 2) {
    io.err(`sbx: templates tag takes a template ID and at least one TAG\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (
    values.build !== undefined &&
    !(sub !== undefined && TAKES_BUILD.includes(sub)) &&
    !clearingCopy
  ) {
    io.err(
      `sbx: --build only applies to templates ${TAKES_BUILD.join(', ')}, and admin clear-copy\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  if (sub === 'cancel' && values.build === undefined) {
    io.err(`sbx: templates cancel needs --build BUILD\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (sub === 'tag' && values.build === undefined) {
    io.err(`sbx: templates tag needs --build BUILD\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.description !== undefined && sub !== 'edit') {
    io.err(`sbx: --description only applies to templates edit\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (sub === 'edit' && values.visibility === undefined && values.description === undefined) {
    io.err(`sbx: templates edit needs --visibility or --description\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (
    sub === 'edit' &&
    values.visibility !== undefined &&
    values.visibility !== 'private' &&
    values.visibility !== 'deployment'
  ) {
    io.err(`sbx: --visibility must be private or deployment\n${usage}`);
    return SBX_EXIT.usage;
  }
  if (values.build !== undefined && !values.build.trim()) {
    io.err(`sbx: --build needs a build id (see mocactl sbx templates show ID)\n${usage}`);
    return SBX_EXIT.usage;
  }
  const subjectAction =
    command === 'admin' && arg === 'subjects' && extra.length > 0 ? extra[0] : undefined;
  if (values.until !== undefined && subjectAction !== 'grant') {
    io.err(`sbx: --until only applies to admin subjects grant\n${usage}`);
    return SBX_EXIT.usage;
  }
  let until: number | undefined;
  if (values.until !== undefined) {
    until = parseUntil(values.until, Math.floor(Date.now() / 1000));
    if (until === undefined) {
      io.err(
        `sbx: --until must be a duration (30m, 2h, 1d) or epoch seconds (not milliseconds) in the future, at most 365 days ahead (got '${sanitizeRemote(values.until)}')\n${usage}`,
      );
      return SBX_EXIT.usage;
    }
  }
  const sizes: Partial<Record<'max-push' | 'max-file', number>> = {};
  for (const flag of ['max-push', 'max-file'] as const) {
    if (values[flag] === undefined) continue;
    const raw = values[flag].trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LIMIT_MIB) {
      io.err(
        `sbx: --${flag} must be a whole number of MiB, 1 to ${MAX_LIMIT_MIB} (got '${values[flag]}')`,
      );
      return SBX_EXIT.usage;
    }
    sizes[flag] = n * 2 ** 20;
  }
  const { 'max-push': maxPush, 'max-file': maxFile } = sizes;
  // Bare `templates` and `credentials` list their subcommands, as bare `sbx` does, first pointing an
  // old script or habit (bare, each once listed its own) at `templates list` or `credentials list`.
  if ((command === 'templates' || command === 'credentials') && arg === undefined) {
    io.err(
      `sbx: ${command} needs a subcommand; to list the ${command}, use 'mocactl sbx ${command} list'\n${usage}`,
    );
    return SBX_EXIT.usage;
  }
  // `run` takes everything after the command (after `--`) as CMD; `put` exactly one PATH; `pull`
  // any number of PATHs; rm, token, env and egress at most one ID; every other command no argument.
  if (command === 'auth' && (arg !== 'token' || extra.length > 0)) {
    io.err(`sbx: auth takes one subcommand, token\n${usage}`);
    return SBX_EXIT.usage;
  }
  const argsOk =
    // run quotes its CMD; claude and codex forward their own flags and prompt to the child.
    command === 'run' ||
    command === 'auth' ||
    command === 'pull' ||
    // proc's arguments are its subcommand's: parseProcArgs checks them.
    command === 'proc' ||
    (command === 'templates' && arg !== undefined) ||
    command === 'claude' ||
    command === 'codex' ||
    ((applying || policySub === 'edit') && extra.length === 0) ||
    // The targeted verbs' arguments are their own: parsePolicyVerb checks them.
    (policySub !== undefined && !applying && policySub !== 'edit') ||
    (command === 'admin'
      ? ((arg === 'settings' || arg === 'failover') && extra.length === 0) ||
        ((arg === 'drain' || arg === 'undrain') && extra.length === 1) ||
        ((arg === 'migrate' || arg === 'move' || arg === 'clear-copy') &&
          extra.length === 1 &&
          !!extra[0]!.trim()) ||
        (arg === 'migrations' && extra.length === 0) ||
        (arg === 'subjects' &&
          (extra.length === 0 ||
            (['enroll', 'unenroll', 'grant', 'revoke'].includes(extra[0]!) && extra.length === 2)))
      : command === 'credentials'
        ? ['list', 'presets'].includes(arg!)
          ? extra.length === 0
          : ['add', 'delete', 'grant', 'revoke', 'scope'].includes(arg!) && extra.length === 1
        : command === 'put'
          ? arg !== undefined && extra.length === 0
          : command === 'mode'
            ? extra.length <= 1
            : extra.length === 0 && (arg === undefined || TAKES_ID_ARG.has(command)));
  if (!argsOk) {
    io.err(
      `sbx: ${command === 'put' ? 'put takes exactly one PATH' : `too many arguments for ${command}`}\n${usage}`,
    );
    return SBX_EXIT.usage;
  }

  // Everything checkable locally is checked before a request (or a refresh) is made. Every id is
  // checked, whether it came from an argument, --sandbox or .sbx/sandbox.json: it goes into URLs
  // and the flight recorder's file name.
  let root: string | undefined;
  // What `up`/`push` were run from, so the plan can say when that is not the work-tree root (#611).
  const cwd = deps.cwd ?? process.cwd();
  if (IN_REPO.has(command) && !(command === 'pull' && !values.apply && values.sandbox)) {
    try {
      root = await repoRoot(cwd);
    } catch (err) {
      if (!(err instanceof PushError)) throw err;
      // doctor with --sandbox has checks that need no repository: it runs them, and says so.
      if (command === 'doctor' && values.sandbox !== undefined) {
        io.err('sbx: not in a git repository: the agent configuration is not checked');
      } else {
        io.err(`sbx: ${err.message}`);
        return SBX_EXIT.usage;
      }
    }
  }
  // pull's PATHs and --exclude PATHs, from the repository's root (#1357). `pull --sandbox` alone
  // reads no repository, but in one its PATHs are still taken from here, as git takes them.
  let pullSelect: PullSelection | undefined;
  if (command === 'pull' && (arg !== undefined || values.exclude?.length)) {
    let top = root;
    if (top === undefined) {
      try {
        top = await repoRoot(cwd);
      } catch (err) {
        if (!(err instanceof PushError)) throw err;
      }
    }
    const sel = pullSelection(top, cwd, positionals.slice(1), values.exclude ?? []);
    if (typeof sel === 'string') {
      io.err(`sbx: ${sel}`);
      return SBX_EXIT.usage;
    }
    pullSelect = sel;
  }
  let id: string | undefined;
  let boundUrl: string | undefined;
  let upBound: string | undefined;
  if (command === 'up') {
    const bound = readBinding(root!);
    boundUrl = bound?.controlPlaneUrl;
    if (bound && !SANDBOX_ID_RE.test(bound.id)) {
      io.err(`sbx: ignoring .sbx/sandbox.json: '${sanitizeRemote(bound.id)}' is not a sandbox id`);
    } else upBound = bound?.id;
    // A binding to a control plane this machine has no login for, while it has one for the
    // control plane it would otherwise use: `up` cannot reach the bound sandbox, so it uses
    // the logged-in control plane and rebinds, as `create` would.
    const other = upFallbackUrl(boundUrl, values['control-plane-url'], env, deps.home ?? homedir());
    if (other) {
      const was = sanitizeRemote(boundUrl!);
      const what = upBound ? `the bound sandbox ${sanitizeRemote(upBound)}` : '.sbx/sandbox.json';
      io.err(
        `sbx up: ${what} is on ${was}, which this machine is not logged in to; this ` +
          `repository's files go to ${sanitizeRemote(other)}, which it is (work not pulled ` +
          `from there stays on ${was})`,
      );
      boundUrl = undefined;
      upBound = undefined;
    }
    // The flag or MOCACTL_SBX_URL naming another control plane: the bound id is not on it.
    const chosen = values['control-plane-url'] || env.MOCACTL_SBX_URL;
    if (chosen && boundUrl && !sameControlPlane(chosen, boundUrl)) upBound = undefined;
  }
  let upLifetime: number | undefined;
  if (command === 'up') {
    const l = parseLifetimeFlag(io, values.lifetime);
    if (l === null) return SBX_EXIT.usage;
    upLifetime = l;
  }
  // `mode MODE [SANDBOX]`: the mode is checked before anything else is looked at.
  if (command === 'mode') {
    if (arg === undefined) {
      io.err(
        `sbx: mode needs a mode: ${MODE_NAMES.slice(0, -1).join(', ')} or ${MODE_NAMES.at(-1)}`,
      );
      return SBX_EXIT.usage;
    }
    if (!isModeName(arg)) {
      io.err(
        `sbx: the mode must be one of ${MODE_NAMES.join(', ')} (got '${sanitizeRemote(arg)}')`,
      );
      return SBX_EXIT.usage;
    }
  }
  // `proc SUB ...`: its arguments, the sandbox among them, before anything else is looked at.
  let proc: ProcArgs | undefined;
  let procId: string | undefined;
  if (command === 'proc') {
    const head = positionals.slice(0, positionals.length - (afterDash?.length ?? 0));
    const r = parseProcArgs(head[1], head.slice(2), afterDash, values);
    if (typeof r === 'string') {
      io.err(`sbx: ${r}\n${usage}`);
      return SBX_EXIT.usage;
    }
    proc = r.args;
    procId = r.sandbox;
  }
  // `[SANDBOX]` as an argument: the one after the command, after `mode`'s MODE, or proc's.
  const idArg =
    command === 'mode'
      ? extra[0]
      : command === 'proc'
        ? procId
        : TAKES_ID_ARG.has(command)
          ? arg
          : undefined;
  // A sandbox named by its name rather than its id (an argument or --sandbox, never the binding,
  // which holds an id): looked up once the API is open. A name shaped like an id (`sbx-abc`) is
  // taken as the id.
  let byName: string | undefined;
  if (TAKES_SANDBOX_FLAG.has(command)) {
    id = idArg ?? values.sandbox;
    if (id !== undefined && !SANDBOX_ID_RE.test(id) && SANDBOX_NAME_RE.test(id)) {
      byName = id;
    }
    if (id === undefined) {
      const bound = readBinding(root ?? deps.cwd ?? process.cwd());
      id = bound?.id;
      boundUrl = bound?.controlPlaneUrl;
    }
    // No sandbox is one of doctor's failed checks (it says how to bind one), not a usage error.
    if (!id && command !== 'doctor') {
      io.err(
        TAKES_ID_ARG.has(command) || command === 'mode' || command === 'proc'
          ? `sbx: ${command} needs a sandbox id or name (or a .sbx/sandbox.json in this repository)`
          : `sbx: ${command} needs --sandbox SANDBOX (an id or name; or a .sbx/sandbox.json in this repository)`,
      );
      return SBX_EXIT.usage;
    }
    if (id !== undefined && byName === undefined && !SANDBOX_ID_RE.test(id)) {
      io.err(`sbx: '${sanitizeRemote(id)}' is not a sandbox id (sbx-…) or name`);
      return SBX_EXIT.usage;
    }
  }
  const addOpts = (name: string) => ({
    name,
    ...(values.preset !== undefined ? { preset: values.preset } : {}),
    ...(values.kind !== undefined ? { kind: values.kind } : {}),
    hosts: (values.host ?? [])
      .flatMap((h) => h.split(','))
      .map((h) => h.trim())
      .filter(Boolean),
  });
  const modeIdle =
    command === 'mode' ? parseLeaseSeconds(io, 'idle-timeout', values['idle-timeout']) : undefined;
  if (modeIdle === null) return SBX_EXIT.usage;
  const modeDrop =
    command === 'mode' ? parseLeaseSeconds(io, 'cache-drop', values['cache-drop']) : undefined;
  if (modeDrop === null) return SBX_EXIT.usage;
  const timeoutRaw = parseTimeout(io, values.timeout);
  if (timeoutRaw === null) return SBX_EXIT.usage;
  const timeout: number | undefined = timeoutRaw;
  // A create's files are read before any request: an unreadable spec is a usage error.
  let createInputs: Exclude<ReturnType<typeof readCreateInputs>, string> | undefined;
  if (sub === 'create' || sub === 'build') {
    const read = readCreateInputs(values.spec!, {
      ...(values.id !== undefined ? { id: values.id } : {}),
      // `build ID`: the template is ID; the route ignores the body's id, the checks use ID.
      ...(sub === 'build' ? { id: extra[0]! } : {}),
      ...(values.image !== undefined ? { image: values.image } : {}),
      ...(values.profile !== undefined ? { profile: values.profile } : {}),
      ...(values.visibility !== undefined ? { visibility: values.visibility } : {}),
      ...(values['gate-record'] !== undefined ? { gateRecord: values['gate-record'] } : {}),
    });
    if (typeof read === 'string') {
      io.err(`sbx: ${read}`);
      return SBX_EXIT.usage;
    }
    createInputs = replicas ? read.map((r) => ({ ...r, body: { ...r.body, replicas } })) : read;
  }
  // `policy apply`'s file too: one that is not a policy, or has no digest to expect, is refused here.
  let policyInput: Exclude<ReturnType<typeof readPolicyFile>, string> | undefined;
  if (applying) {
    const read = readPolicyFile(resolve(cwd, values.file!), values.expect);
    if (typeof read === 'string') {
      io.err(`sbx: ${read}\n${usage}`);
      return SBX_EXIT.usage;
    }
    policyInput = read;
  }
  // A targeted verb's words, and `profile set`'s file, before any request too.
  let policyVerb: PolicyVerb | undefined;
  if (policySub !== undefined && !applying && policySub !== 'edit') {
    let profile: SbxPolicyProfile | undefined;
    if (settingProfile) {
      const read = readProfileFile(resolve(cwd, values.file!));
      if (typeof read === 'string') {
        io.err(`sbx: ${read}\n${usage}`);
        return SBX_EXIT.usage;
      }
      profile = read;
    }
    const parsedVerb = parsePolicyVerb(positionals.slice(1), profile);
    if (typeof parsedVerb === 'string') {
      io.err(`sbx: ${parsedVerb}\n${usage}`);
      return SBX_EXIT.usage;
    }
    policyVerb = parsedVerb;
  }
  let script: string | undefined;
  if (command === 'run') {
    // Each word quoted: `run -- grep 'a b' f` runs exactly that, and `$HOME` stays literal. Shell
    // syntax is for a script on stdin, or `-- sh -c '...'`.
    script = positionals.slice(1).map(q).join(' ');
    if (!script) {
      if (deps.stdinIsTTY === true || !deps.readStdin) {
        io.err('sbx: run needs a command (sbx run -- CMD ...), or a script on stdin');
        return SBX_EXIT.usage;
      }
      script = await deps.readStdin();
    }
    if (!script.trim()) {
      io.err('sbx: run needs a command (sbx run -- CMD ...), or a script on stdin');
      return SBX_EXIT.usage;
    }
  }
  let content: Buffer | PutFile | undefined;
  let target: string | undefined;
  if (command === 'put') {
    target = workspacePath(arg!);
    if (!target) {
      io.err(`sbx: put writes under ${WORKSPACE}; '${arg}' is not under it`);
      return SBX_EXIT.usage;
    }
  }
  if (command === 'put' && values.fromfile !== undefined) {
    // A local file is read as it is sent, in parts: it has no size cap, and stdin is not read.
    const from = resolve(cwd, values.fromfile);
    let st;
    try {
      st = statSync(from);
    } catch (err) {
      const why = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : String(err);
      io.err(`sbx: --fromfile: cannot read '${values.fromfile}': ${why}`);
      return SBX_EXIT.usage;
    }
    if (!st.isFile()) {
      io.err(`sbx: --fromfile: '${values.fromfile}' is not a regular file`);
      return SBX_EXIT.usage;
    }
    content = { path: from, size: st.size };
  } else if (command === 'put') {
    if (deps.stdinIsTTY === true || !deps.readStdinBytes) {
      io.err(
        'sbx: put writes its stdin: pipe or redirect the content (sbx put PATH < FILE), ' +
          'or name a local file (sbx put PATH --fromfile FILE)',
      );
      return SBX_EXIT.usage;
    }
    // One byte past the cap is enough to refuse: a huge stdin is never held in full.
    content = await deps.readStdinBytes(MAX_STDIN_BYTES + 1);
    if (content.length > MAX_STDIN_BYTES) {
      io.err(
        `sbx: stdin is ${mib(content.length)}, over the ${mib(MAX_STDIN_BYTES)} one Exec can carry; ` +
          'name the file instead (`mocactl sbx put PATH --fromfile FILE`), which sends it in parts',
      );
      return SBX_EXIT.usage;
    }
  }
  let createBody: SbxSandboxCreate | undefined;
  if (command === 'create') {
    const labels = parseLabels(io, values.label ?? []);
    if (!labels) return SBX_EXIT.usage;
    const mode = values.mode;
    if (mode !== undefined && !isModeName(mode)) {
      io.err(`sbx: --mode must be one of ${MODE_NAMES.join(', ')} (got '${sanitizeRemote(mode)}')`);
      return SBX_EXIT.usage;
    }
    const idle = parseLeaseSeconds(io, 'idle-timeout', values['idle-timeout']);
    if (idle === null) return SBX_EXIT.usage;
    const drop = parseLeaseSeconds(io, 'cache-drop', values['cache-drop']);
    if (drop === null) return SBX_EXIT.usage;
    const lifetime = parseLifetimeFlag(io, values.lifetime);
    if (lifetime === null) return SBX_EXIT.usage;
    // Creating with a lease mode is an upgrade: the user's own act, never an agent's (spec §8.1).
    if (mode !== undefined && modeRank(mode) > 0 && deps.stdinIsTTY !== true) {
      io.err(`sbx: ${UPGRADE_NEEDS_TTY}`);
      return SBX_EXIT.usage;
    }
    createBody = {
      template: values.template ?? DEFAULT_TEMPLATE,
      ...(values.name ? { name: values.name } : {}),
      ...(Object.keys(labels).length ? { labels } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(idle !== undefined ? { idleTimeoutS: idle } : {}),
      ...(drop !== undefined ? { cacheDropS: drop } : {}),
      ...(lifetime !== undefined ? { idleLifetimeS: lifetime } : {}),
    };
  }

  if (command === 'credentials') {
    // The catalog is local: no login, no request, no stdin.
    if (arg === 'presets') return listPresets({ io, json: values.json === true });
    if (['add', 'delete', 'grant', 'revoke', 'scope'].includes(arg ?? '')) {
      if (!extra[0]) {
        io.err(`sbx: credentials ${arg} needs a NAME\n${usage}`);
        return SBX_EXIT.usage;
      }
    }
    if (arg === 'add') {
      const bad = addProblem({
        ...addOpts(extra[0]!),
        readStdin: async () => '',
        stdinIsTTY: false,
      });
      if (bad) {
        io.err(`sbx: ${bad}`);
        return SBX_EXIT.usage;
      }
    }
  }

  // A sandbox bound by .sbx/sandbox.json lives on the control plane `sbx up` used, which may not be
  // the one remembered at login (a `sbx mcp` started by an agent has no MOCACTL_SBX_URL): the flag
  // and the environment still win (R5j).
  const flagUrl = values['control-plane-url'] || (env.MOCACTL_SBX_URL ? undefined : boundUrl);
  const fromBinding = !values['control-plane-url'] && flagUrl !== undefined;
  // --record F: every HTTP attempt this command makes, the login's refresh included, so the record
  // is opened (or refused) before the runtime's clients exist. Exec calls are gRPC: the flight
  // recorder has them (ctx.execRecord below), never this record.
  if (values.record !== undefined) {
    const r = openCallRecord(values.record, `sbx ${command}`, deps.now);
    if ('error' in r) {
      io.err(`sbx: ${r.error}`);
      return SBX_EXIT.usage;
    }
    record.recorder = r;
    const base = resolveSbxUrl(
      flagUrl,
      env,
      loadConfig(resolvePaths(env, deps.home ?? homedir())).config,
      loginControlPlaneUrl(env, deps.home ?? homedir()),
    );
    deps = { ...deps, fetchImpl: r.wrap(deps.fetchImpl ?? fetch, base ?? 'http://invalid') };
  }
  const opened = await openSbx({ controlPlaneUrl: flagUrl }, env, io, deps, {
    login: OWN_LOGIN.has(command),
    ...(fromBinding ? { urlFrom: '.sbx/sandbox.json' } : {}),
  });
  if (typeof opened === 'number') return opened;
  // MOCACTL_SBX_RUN_ID: a caller's optional label on this command's records, never required; one
  // that is not an id is ignored (an agent's tools must not stop over a label), and said once.
  const runEnv = env.MOCACTL_SBX_RUN_ID;
  if (runEnv !== undefined && runEnv !== '' && !CALL_ID_RE.test(runEnv)) {
    io.err(`sbx: MOCACTL_SBX_RUN_ID is not an id (${CALL_ID_RE}); not recorded`);
  }
  const run = runEnv && CALL_ID_RE.test(runEnv) ? runEnv : undefined;
  const ctx: SbxCtx = {
    ...opened,
    io,
    json: values.json === true,
    signal: deps.signal,
    execRecord: {
      stateDir: opened.rt.paths.stateDir,
      command: `sbx ${command}`,
      invocation: record.recorder?.invocation ?? randomUUID(),
      ...(run !== undefined ? { run } : {}),
    },
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.random ? { random: deps.random } : {}),
  };
  if (byName !== undefined) {
    const found = await resolveSandboxName(ctx, byName, { expired: command === 'rm' });
    if (typeof found === 'number') return found;
    id = found;
  }
  /** Where `get` and `doctor` look for the live `sbx mcp` sessions: the binding root, when it binds this sandbox. */
  const hintsAt = (r: string | undefined) =>
    r !== undefined && id !== undefined && readBoundSandbox(r) === id
      ? { root: r, probe: deps.probe ?? realProbe, procOf: deps.procOf ?? realProcOf }
      : undefined;
  // claude and codex pass an explicit sandbox on to the `sbx mcp` they start: as the id it resolved
  // to, which codex's TOML can carry only because an id needs no escaping.
  const sandboxFlag = values.sandbox !== undefined ? id : undefined;

  switch (command) {
    case 'login': {
      const raw = values['test-user'];
      // A test-user login prints no device code, so it needs neither the clipboard nor the browser.
      if (raw === undefined) {
        return cmdLogin(
          ctx,
          values['control-plane-url'] !== undefined,
          values['no-browser'] ? undefined : deps.loginHelpers,
        );
      }
      // Validated before any network call, so a typo costs nothing and reports as usage, in the
      // words `mocactl login --test-user` uses for the same mistake.
      if (!/^[0-9]+$/.test(raw) || Number(raw) < 1) {
        io.err(
          `sbx: --test-user needs a whole number from 1 (got ${JSON.stringify(raw)})\n${usage}`,
        );
        return SBX_EXIT.usage;
      }
      return cmdLoginTestUser(ctx, Number(raw), env, values['control-plane-url'] !== undefined);
    }
    case 'logout':
      return cmdLogout(ctx);
    case 'auth':
      return cmdAuthToken(ctx);
    case 'quota':
      return cmdQuota(ctx);
    case 'settings':
      return cmdSettings(ctx);
    case 'policy':
      if (applying)
        return cmdApplyPolicy(ctx, policyInput!, {
          yes: values.yes === true,
          dryRun: values['dry-run'] === true,
        });
      if (policySub === 'edit')
        return cmdEditPolicy(ctx, deps.editor ?? ((f) => policyEditor(env, f)), {
          dryRun: values['dry-run'] === true,
        });
      if (policyVerb)
        return cmdPolicyVerb(ctx, policyVerb, {
          yes: values.yes === true,
          dryRun: values['dry-run'] === true,
        });
      return cmdPolicy(ctx, { verbose: values.verbose === true });
    case 'templates':
      if (arg === 'create' || arg === 'build') {
        if (values['dry-run']) return cmdDryRun(ctx, createInputs!);
        return cmdCreateTemplates(ctx, createInputs!, {
          ...(arg === 'build' ? { build: extra[0]! } : {}),
          ...(timeout !== undefined ? { timeoutS: timeout } : {}),
        });
      }
      if (arg === 'follow')
        return cmdFollowTemplate(ctx, extra[0]!, {
          ...(values.build !== undefined ? { build: values.build } : {}),
          ...(timeout !== undefined ? { timeoutS: timeout } : {}),
        });
      if (arg === 'cancel') return cmdCancelBuild(ctx, extra[0]!, values.build!);
      if (arg === 'show') return cmdShowTemplate(ctx, extra[0]!, values.build);
      if (arg === 'tag') return cmdTagTemplate(ctx, extra[0]!, extra.slice(1), values.build!);
      if (arg === 'untag') return cmdUntagTemplate(ctx, extra[0]!, extra[1]!);
      if (arg === 'edit')
        return cmdEditTemplate(ctx, extra[0]!, {
          ...(values.visibility !== undefined ? { visibility: values.visibility } : {}),
          ...(values.description !== undefined ? { description: values.description } : {}),
        });
      if (arg === 'transfer') return cmdTransferTemplate(ctx, extra[0]!, extra[1]!);
      if (arg === 'promote') return cmdPromote(ctx, extra[0]!, values.demote === true);
      if (arg === 'owners') return cmdOwners(ctx, values.enable === true);
      if (arg === 'activate')
        return cmdActivate(ctx, extra[0]!, {
          ...(values.build !== undefined ? { build: values.build } : {}),
          ...(leaseSeconds !== undefined ? { leaseSeconds } : {}),
          wait: values.wait === true,
          ...(timeout !== undefined ? { timeoutS: timeout } : {}),
        });
      if (arg === 'deactivate')
        return cmdDeactivate(ctx, extra[0]!, values['stop-now'] === true, values.all === true);
      if (arg === 'quota') return cmdSetQuota(ctx, extra[0]!, quotaBody!);
      if (arg === 'retire')
        return cmdRetire(ctx, extra[0]!, {
          ...(values.build !== undefined ? { build: values.build } : {}),
          ...(values.reason !== undefined ? { reason: values.reason } : {}),
          wait: values.wait === true,
          ...(timeout !== undefined ? { timeoutS: timeout } : {}),
        });
      return cmdTemplates(ctx, {
        mine: values.mine === true,
        all: values.all === true,
        ...(values.owner !== undefined ? { owner: values.owner.trim() } : {}),
      });
    case 'admin':
      if (arg === 'settings') return cmdAdminSettings(ctx);
      if (arg === 'failover') return cmdAdminFailover(ctx, values.host?.[0]);
      if (arg === 'drain')
        return cmdAdminDrain(ctx, extra[0]!, {
          ...(graceSeconds !== undefined ? { graceSeconds } : {}),
          ...(values.reason !== undefined ? { reason: values.reason } : {}),
        });
      if (arg === 'undrain') return cmdAdminUndrain(ctx, extra[0]!);
      if (arg === 'migrations') return cmdAdminMigrations(ctx);
      if (arg === 'migrate') {
        const wait = {
          yes: values.yes === true,
          wait: values.wait === true,
          ...(timeout !== undefined ? { timeoutS: timeout } : {}),
        };
        if (values.cancel) return cmdAdminMigrateCancel(ctx, extra[0]!, wait.yes);
        if (values.abandon) return cmdAdminMigrateAbandon(ctx, extra[0]!, movedBack, wait.yes);
        if (values.undo) return cmdAdminUndo(ctx, extra[0]!, wait);
        return cmdAdminMigrate(
          ctx,
          extra[0]!,
          {
            ...(values.to !== undefined ? { to: values.to } : {}),
            ...(values.host !== undefined ? { host: values.host[0]! } : {}),
            ...(graceSeconds !== undefined ? { graceSeconds } : {}),
          },
          wait,
        );
      }
      if (arg === 'move') {
        if (values.cancel) return cmdAdminMoveCancel(ctx, extra[0]!, values.yes === true);
        return cmdAdminMove(
          ctx,
          extra[0]!,
          {
            ...(values.to !== undefined ? { to: values.to } : {}),
            ...(graceSeconds !== undefined ? { graceSeconds } : {}),
          },
          values.yes === true,
        );
      }
      if (arg === 'clear-copy')
        return cmdAdminClearCopy(
          ctx,
          extra[0]!,
          values.build!,
          values.host![0]!,
          values.yes === true,
        );
      if (extra.length === 0) return cmdSubjects(ctx);
      return cmdSubjectChange(
        ctx,
        extra[0] as 'enroll' | 'unenroll' | 'grant' | 'revoke',
        extra[1]!,
        until,
      );
    case 'hosts':
      return cmdHosts(ctx);
    case 'create':
      return cmdCreate(ctx, createBody!, {
        seed: values.seed === true,
        ...(deps.execFactory ? { factory: deps.execFactory } : {}),
      });
    case 'list':
      return cmdLs(ctx, values.all === true, {
        includeDeleted: values['include-deleted'] === true,
      });
    case 'get':
      return cmdGet(ctx, id!, deps.execFactory, hintsAt(bindingRoot(cwd)));
    case 'mode':
      return cmdMode(ctx, id!, arg as SandboxModeName, {
        ...(modeIdle !== undefined ? { idleTimeoutS: modeIdle } : {}),
        ...(modeDrop !== undefined ? { cacheDropS: modeDrop } : {}),
        tty: deps.stdinIsTTY === true,
        boundHere: readBoundSandbox(deps.cwd ?? process.cwd()) === id,
        ...(deps.execFactory ? { factory: deps.execFactory } : {}),
      });
    case 'reset':
      return cmdReset(ctx, id!, deps.execFactory);
    case 'proc':
      return cmdProc(ctx, id!, proc!, deps.execFactory, { stdoutIsTTY: deps.stdoutIsTTY === true });
    case 'rm': {
      // The bound sandbox gone, its configuration goes too: `sbx rm` takes back what `up` added.
      const f = findSandboxFile(deps.cwd ?? process.cwd());
      const bindingRoot = f ? dirname(dirname(f)) : undefined;
      const bound = bindingRoot !== undefined && readBoundSandbox(bindingRoot) === id;
      // "Already gone" only from the control plane the binding names: another one not knowing
      // the id says nothing about the bound sandbox, so that 404 stays a failure.
      const bindingUrl =
        bindingRoot !== undefined ? readBinding(bindingRoot)?.controlPlaneUrl : undefined;
      const sameCp = bindingUrl !== undefined && normalizeUrl(bindingUrl) === normalizeUrl(ctx.url);
      // Never delete unpulled work unasked: checked first, unless --force (final review I3).
      if (!values.force) {
        const refused = await checkBeforeRm(ctx, id!, bound, deps.execFactory);
        if (refused !== undefined) return refused;
      }
      const code = await cmdRm(ctx, id!, {
        goneOk: bound && sameCp,
        ...(deps.execFactory ? { factory: deps.execFactory } : {}),
      });
      if (code !== SBX_EXIT.ok || values['keep-config'] || !bound) return code;
      return unbind(ctx, bindingRoot!);
    }
    case 'credentials':
      if (arg === 'scope') return scopeAllCredential(ctx, extra[0]!);
      if (arg === 'add' || arg === 'grant' || arg === 'revoke') {
        const flags = parseTargetFlags(values);
        let target: ResolvedTarget | undefined;
        // grant and revoke default to --here; add stays unscoped without a target.
        if (arg !== 'add' || targetGiven(flags)) {
          const t = await resolveTarget(ctx, flags, cwd);
          if ('exit' in t) return t.exit;
          if ('usage' in t) {
            io.err(`sbx: ${t.usage}`);
            return SBX_EXIT.usage;
          }
          target = t;
        }
        if (arg === 'grant') {
          return grantCredential(ctx, extra[0]!, target!, {
            only: values.only === true,
            yes: values.yes === true,
          });
        }
        if (arg === 'revoke') return revokeCredential(ctx, extra[0]!, target!);
        return addCredential(ctx, {
          ...addOpts(extra[0]!),
          ...(target ? { target } : {}),
          readStdin: deps.readStdin ?? (async () => ''),
          stdinIsTTY: deps.stdinIsTTY === true || !deps.readStdin,
        });
      }
      return arg === 'delete' ? deleteCredential(ctx, extra[0]!) : listCredentials(ctx, cwd);
    case 'doctor':
      return cmdDoctor(
        ctx,
        root,
        id,
        deps.execFactory,
        deps.claudeVersion,
        deps.piVersion,
        deps.agentop,
        hintsAt(bindingRoot(root ?? cwd)),
      );
    case 'token':
      return cmdToken(ctx, id!, renewEvery);
    case 'egress':
      return cmdEgress(ctx, id!, values.ndjson === true, values.verify === true);
    case 'run':
      return cmdRun(ctx, id!, script!, timeout, deps.execFactory, runRetry(env, deps, ctx));
    case 'put':
      return cmdPut(
        ctx,
        id!,
        target!,
        content!,
        deps.execFactory,
        runRetry(env, deps, ctx),
        deps.putPartBytes,
      );
    case 'mcp': {
      const root = bindingRoot(cwd);
      const optedIn =
        root !== undefined &&
        readBindingFile(join(root, '.sbx', 'sandbox.json'))?.leaseHints === true;
      return cmdMcp(ctx, id!, deps.mcpTransport, deps.execFactory, readImages(env), {
        ...(root !== undefined ? { hintRoot: root } : {}),
        startupBeat: optedIn || leaseHintsEnv(env),
        ...(deps.probe ? { probe: deps.probe } : {}),
        ...(deps.monotonicUs ? { monotonicUs: deps.monotonicUs } : {}),
        ...(deps.onTerminate ? { onTerminate: deps.onTerminate } : {}),
        ...(deps.mcpSessionEndMs !== undefined ? { sessionEndMs: deps.mcpSessionEndMs } : {}),
      });
    }
    case 'claude':
      // As for codex: only an explicit --sandbox is passed on — without one, the `mocactl sbx mcp`
      // that claude starts resolves the binding itself, so the agent follows .sbx/sandbox.json as
      // it changes. Claude Code passes its whole environment to a stdio server, so the env-var
      // URL case needs no help (#639 was Codex-specific); an explicit --control-plane-url is
      // forwarded (as the normalized ctx.url) because a flag is not the environment. The local
      // tools are denied unless this is a repository `up --cortex` set up (#702); outside a
      // repository, or with a record that cannot be read, they are denied.
      return cmdClaude(
        ctx,
        positionals.slice(1),
        deps.claude ?? {},
        sandboxFlag,
        values['control-plane-url'] !== undefined ? ctx.url : undefined,
        await repoRoot(cwd).then(cortexMode, () => false),
      );
    case 'codex':
      // Only an explicit --sandbox is passed on: without one, the `mocactl sbx mcp` that codex
      // starts resolves the binding itself, so the agent follows .sbx/sandbox.json as it changes.
      // --control-plane-url is forwarded (as the normalized ctx.url) because codex does not give
      // the server its environment, so the server cannot see MOCACTL_SBX_URL or the flag (#639
      // review); FORWARDED_ENV carries the env-var case.
      return cmdCodex(
        ctx,
        positionals.slice(1),
        deps.codex ?? {},
        sandboxFlag,
        values['control-plane-url'] !== undefined ? ctx.url : undefined,
      );
    case 'up':
      return cmdUp(
        ctx,
        root!,
        {
          force: false,
          includeSecrets: values['include-secrets'] === true,
          ...(maxPush !== undefined ? { maxPush } : {}),
          ...(maxFile !== undefined ? { maxFile } : {}),
          ...(values.template ? { template: values.template } : {}),
          ...(values.name ? { name: values.name } : {}),
          ...(upLifetime !== undefined ? { idleLifetimeS: upLifetime } : {}),
          noAgentConfig: values['no-agent-config'] === true,
          ...(values['no-move-allow'] === true ? { noMoveAllow: true } : {}),
          cortex: values.cortex === true,
          ...(values['lease-hints'] === true
            ? {
                leaseHints: true,
                claudeVersion: await Promise.resolve(
                  (deps.claudeVersion ?? installedClaudeVersion)(),
                ),
              }
            : {}),
          ...(values['no-lease-hints'] === true ? { noLeaseHints: true } : {}),
          ...(upBound ? { boundId: upBound } : {}),
          cwd,
        },
        deps.execFactory,
        deps.agentop,
      );
    case 'push':
      return cmdPush(
        ctx,
        root!,
        id!,
        {
          force: values.force === true,
          includeSecrets: values['include-secrets'] === true,
          ...(maxPush !== undefined ? { maxPush } : {}),
          ...(maxFile !== undefined ? { maxFile } : {}),
          cwd,
        },
        deps.execFactory,
      );
    case 'status':
      return cmdStatus(ctx, id!, deps.execFactory);
    case 'pull':
      return cmdPull(
        ctx,
        id!,
        {
          apply: values.apply === true,
          ...(values.out !== undefined ? { out: values.out } : {}),
          ...(root ? { root } : {}),
          ...(pullSelect
            ? {
                select: pullSelect,
                args: [
                  ...positionals.slice(1),
                  ...(values.exclude ?? []).flatMap((p) => ['--exclude', p]),
                ],
              }
            : {}),
        },
        deps.cwd ?? process.cwd(),
        deps.execFactory,
      );
    default:
      return cmdEnv(ctx, id!);
  }
}

/**
 * `--until` for `admin subjects grant`: a duration from now (`30m`, `2h`, `1d`) or
 * epoch seconds, in the future either way and at most 365 days ahead; undefined when it is
 * neither. The control plane's own bound is 366 days from ITS clock (so epoch milliseconds are
 * refused); a day less here leaves room for a client clock that runs ahead of the server's.
 */
const MAX_GRANT_SECONDS = 365 * 86_400;
export function parseUntil(raw: string, nowS: number): number | undefined {
  const d = /^([1-9][0-9]*)([mhd])$/.exec(raw);
  const n = d
    ? nowS + Number(d[1]) * { m: 60, h: 3600, d: 86_400 }[d[2] as 'm' | 'h' | 'd']
    : /^[1-9][0-9]*$/.test(raw)
      ? Number(raw)
      : Number.NaN;
  return Number.isSafeInteger(n) && n > nowS && n <= nowS + MAX_GRANT_SECONDS ? n : undefined;
}

/** `hint`'s flags: its own table, so a flag it does not take is its own (exit 0) refusal. */
const HINT_OPTIONS = {
  session: { type: 'string' },
  sandbox: { type: 'string' },
  'control-plane-url': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  'agent-pid': { type: 'string' },
  // `sbx hook`'s, to its detached `sbx hint` (always the same binary): internal.
  seq: { type: 'string' },
  'at-ms': { type: 'string' },
  agent: { type: 'string' },
  conversation: { type: 'string' },
  'hook-event': { type: 'string' },
} satisfies ParseArgsConfig['options'];
/** A decimal integer JS holds exactly, or undefined. */
const exactInt = (raw: string | undefined): number | undefined =>
  raw !== undefined && /^\d{1,16}$/.test(raw) && Number.isSafeInteger(Number(raw))
    ? Number(raw)
    : undefined;
/** git's `.sbx/` check within `hint`'s budget. */
const HINT_GIT_MS = 2_000;

/**
 * `mocactl sbx hint KIND` (lease hints spec §3.3): one hint on the direct path, for the session of
 * the one live `sbx mcp` record here (or `--session`'s, or `--agent-pid`'s child).
 * A hook's call: it exits 0 on every outcome, with one stderr line when nothing was sent, and all
 * of it (the login and its refresh, a name's lookup, the mint and the call) within one budget from
 * its start. `seq` and `at_unix_ms` are stamped first.
 */
async function sbxHint(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: Io,
  deps: SbxDeps,
): Promise<number> {
  const now = deps.now ?? Date.now;
  let seq = (deps.monotonicUs ?? monotonicUs)();
  let atUnixMs = now();
  const deadlineAt = Date.now() + HINT_BUDGET_MS;
  const budget = deps.hintBudget?.() ?? AbortSignal.timeout(HINT_BUDGET_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, budget]) : budget;
  let stateDir: string | undefined;
  try {
    stateDir = resolvePaths(env, deps.home ?? homedir()).stateDir;
  } catch {
    // An unusable MOCACTL_PROFILE: said when the login is opened; nothing is recorded.
  }
  let kind = 'hint';
  let sbxId: string | undefined;
  let session: string | null = null;
  let live: number | undefined;
  let via: 'hook' | 'agent-pid' | undefined;
  let hookEvent: string | undefined;
  /** Ends the command: says why nothing was sent (unless already said), records it; exit 0. */
  const done = (
    outcome: 'sent' | 'skipped' | 'lost',
    why?: string,
    o: { said?: boolean; mintMs?: number; callMs?: number } = {},
  ) => {
    if (why !== undefined && !o.said) io.err(`sbx hint: ${kind} not sent${why}`);
    if (stateDir !== undefined && sbxId !== undefined && SANDBOX_ID_RE.test(sbxId)) {
      recordHint(
        stateDir,
        sbxId,
        {
          kind,
          session,
          seq: Number(seq),
          at_unix_ms: atUnixMs,
          outcome,
          ...(via ? { via } : {}),
          ...(hookEvent !== undefined ? { hook_event: hookEvent } : {}),
          ...(why !== undefined ? { error: why.trim().replace(/^: /, '') } : {}),
          ...(outcome === 'skipped' && live !== undefined ? { live } : {}),
          ...(o.mintMs !== undefined ? { mint_ms: o.mintMs } : {}),
          ...(o.callMs !== undefined ? { call_ms: o.callMs } : {}),
        },
        now,
      );
    }
    if (budget.aborted) deps.leftPending?.();
    return SBX_EXIT.ok;
  };
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        strict: true,
        options: HINT_OPTIONS,
      });
    } catch (err) {
      return done('skipped', `: ${sanitizeRemote((err as Error).message)}`);
    }
    const { values, positionals } = parsed;
    if (values.help) {
      io.out((sbxCommandUsage(['hint']) ?? '') + '\n');
      return SBX_EXIT.ok;
    }
    const kinds = LEASE_HINT_KINDS as readonly string[];
    if (positionals.length !== 2 || !kinds.includes(positionals[1]!)) {
      const got = positionals[1] !== undefined ? ` (got '${sanitizeRemote(positionals[1])}')` : '';
      return done('skipped', `: hint takes one KIND: ${LEASE_HINT_KINDS.join(', ')}${got}`);
    }
    kind = positionals[1]!;
    // A hook's stamps, taken when the hook ran, in place of this command's.
    const handed = { seq: exactInt(values.seq), atMs: exactInt(values['at-ms']) };
    if (
      (values.seq !== undefined && handed.seq === undefined) ||
      (values['at-ms'] !== undefined && handed.atMs === undefined)
    ) {
      return done('skipped', ': --seq and --at-ms take a whole number');
    }
    const agentPid = exactInt(values['agent-pid']);
    // Only the hook (its internal --hook-event marks it) may pass 0: it found no agent.
    const fromHook = agentPid !== undefined && values['hook-event'] !== undefined;
    if (values['agent-pid'] !== undefined && !((agentPid ?? 0) > 0 || fromHook)) {
      return done('skipped', ': --agent-pid takes a process id (1 or more)');
    }
    if (agentPid !== undefined && values.session !== undefined) {
      return done('skipped', ': pass --session or --agent-pid, not both');
    }
    if (handed.seq !== undefined) seq = BigInt(handed.seq);
    if (handed.atMs !== undefined) atUnixMs = handed.atMs;
    if (agentPid !== undefined) via = fromHook ? 'hook' : 'agent-pid';
    if (
      via &&
      values['hook-event'] !== undefined &&
      /^[A-Za-z]{1,32}$/.test(values['hook-event'])
    ) {
      hookEvent = values['hook-event'];
    }
    const conversation =
      values.conversation !== undefined && SESSION_ID_RE.test(values.conversation)
        ? values.conversation
        : undefined;
    const agent = agentName(values.agent);
    const f = findSandboxFile(deps.cwd ?? process.cwd(), HINT_GIT_MS);
    const root = f ? dirname(dirname(f)) : undefined;
    const binding = f ? readBindingFile(f) : undefined;
    const id = values.sandbox ?? binding?.id;
    if (!id) return done('skipped', ': no sandbox is bound here');
    const byName = !SANDBOX_ID_RE.test(id) && SANDBOX_NAME_RE.test(id) ? id : undefined;
    if (!SANDBOX_ID_RE.test(id) && byName === undefined) {
      return done('skipped', `: '${sanitizeRemote(id)}' is not a sandbox id (sbx-…) or name`);
    }
    const probe = deps.probe ?? realProbe;
    const pick = (x: string): HintSessionRecord | string => {
      const found = root ? hintSessions(root, x, probe).live : [];
      live = found.length;
      return pickSession(found, values.session, agentPid, deps.procOf);
    };
    let rec: HintSessionRecord | undefined;
    if (byName === undefined) {
      sbxId = id;
      const p = pick(id);
      if (typeof p === 'string') return done('skipped', `: ${p}`);
      rec = agent !== undefined ? { ...p, agent } : p;
      session = p.sessionId;
    }
    const boundUrl = values.sandbox === undefined ? binding?.controlPlaneUrl : undefined;
    const flagUrl = values['control-plane-url'] || (env.MOCACTL_SBX_URL ? undefined : boundUrl);
    const fromBinding = !values['control-plane-url'] && flagUrl !== undefined;
    const opened = await bounded(
      openSbx({ controlPlaneUrl: flagUrl }, env, io, deps, {
        ...(fromBinding ? { urlFrom: '.sbx/sandbox.json' } : {}),
      }),
      signal,
    );
    // openSbx said why (no login, the control plane unreachable).
    if (typeof opened === 'number') return done('lost', ': no login', { said: true });
    if (byName !== undefined) {
      const ctx: SbxCtx = { ...opened, io, json: false, signal };
      const found = await bounded(resolveSandboxName(ctx, byName, { expired: false }), signal);
      if (typeof found === 'number') return done('lost', ': no such sandbox', { said: true });
      sbxId = found;
      const p = pick(found);
      if (typeof p === 'string') return done('skipped', `: ${p}`);
      rec = agent !== undefined ? { ...p, agent } : p;
      session = p.sessionId;
    }
    const r = await sendHint(opened.api, {
      kind: kind as LeaseHintKindName,
      sandboxId: sbxId!,
      session: rec!,
      seq,
      atUnixMs,
      signal,
      deadlineAt,
      now,
      ...(deps.execFactory ? { factory: deps.execFactory } : {}),
      ...(conversation !== undefined ? { extras: { conversationId: conversation } } : {}),
    });
    const times = {
      ...(r.mintMs !== undefined ? { mintMs: r.mintMs } : {}),
      ...(r.callMs !== undefined ? { callMs: r.callMs } : {}),
    };
    if (r.error !== undefined) return done('lost', sanitizeRemote(r.error), times);
    return done('sent', undefined, times);
  } catch (err) {
    return done('lost', sanitizeRemote(lostText(err, signal, HINT_BUDGET_MS)));
  }
}
