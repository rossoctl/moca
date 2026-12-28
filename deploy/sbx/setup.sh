#!/usr/bin/env bash
# deploy/sbx/setup.sh -- install or update SBX0 (the sandbox relay, Redis and the sandbox control
# plane) in one namespace of a shared OpenShift cluster
# (docs/specs/2026-10-15-sbx0-internal-sandbox-service-design.md §8.1).
#
#   deploy/sbx/setup.sh [--env-file FILE]
#
# Inputs (environment, or FILE sourced with `set -a`):
#   SBX_NAMESPACE           required; must exist
#   SBX_ATTACH_HOST, SBX_EXEC_HOST, SBX_API_HOST
#                           required; three distinct DNS names (one Route, one certificate each)
#   SBX_IMAGE               required; the relay and control-plane image
#   SBX_WORKERS             required; the template worker ids, whitespace-separated
#   SBX_GITHUB_CLIENT_ID    required with SBX_IDENTITY_PROVIDER=github (the default); the
#                           deployment's own GitHub OAuth app (device-flow login)
#   SBX_IDENTITY_PROVIDER   optional; github (the default) or oidc. With oidc, SBX_GITHUB_CLIENT_ID
#                           is not required, SBX_OIDC_ISSUER, SBX_OIDC_CLIENT_ID and
#                           SBX_OIDC_REDIRECT_URI are (SBX_OIDC_SCOPE optional), all written to
#                           moca-settings, which the base's env wiring reads; and the client secret
#                           must already sit in a Secret named moca-oidc, key SH_OIDC_CLIENT_SECRET
#                           -- setup.sh never touches it (docs/operate/oidc-login.md). Subjects
#                           in SBX_ALLOWED_SUBJECTS and SBX_ADMIN_SUBJECTS are then oidc:<provider
#                           sub> entries, per the control plane's subject grammar; a mixed list is
#                           accepted, so a GitHub enrollment survives the switch
#   SBX_TRUSTED_PROXY_HOPS  optional, with oidc only; how many proxies in front of the control plane
#                           append to X-Forwarded-For, default 1 (the sbx-api Route's router, whose
#                           Route pins append); 0 keys every client by the socket peer. It decides
#                           the client address the OIDC login start's per-source bound keys on
#                           (#716): with 0 behind the router, every login shares the router's
#                           address
#   SBX_OIDC_MAX_PENDING_PER_SOURCE
#                           optional, with oidc only; live OIDC login starts one client address may
#                           hold; empty (the default) is the control plane's 20, 0 turns it off
#   SBX_OIDC_GROUP_CLAIM    optional, with oidc only (#1282); the id_token claim carrying the
#                           user's groups (w3id emits `groups2`), for login-time enrollment:
#                           membership in SBX_OIDC_ENROLL_GROUP enrolls, decided from the
#                           verified token at login — stateless, no store writes, leaving the
#                           group takes effect at the next login
#   SBX_OIDC_ENROLL_GROUP   optional, with oidc only; the group whose membership means "may
#                           enroll"; needs SBX_OIDC_GROUP_CLAIM
#   SBX_ALLOWED_SUBJECTS    required; comma-separated github:<numeric id> or oidc:<provider sub>,
#                           who may log in; also test:<n> with SBX_TEST_USERS (each n the count
#                           mints)
#   SBX_ADMIN_SUBJECTS      optional; comma-separated github:<numeric id> or oidc:<provider sub>;
#                           also test:<n> with SBX_TEST_USERS (each n the count mints)
#   SBX_TEST_USERS          optional; 1-1000: how many synthetic test:<n> logins the control plane
#                           serves behind a shared secret (ADR-0045, dev/test only), so
#                           `mocactl sbx login --test-user N` (#1004) works browser-free. The secret
#                           is generated once and kept in the Secret moca-test-users; unset or 0
#                           serves none, and a re-run deletes the Secret. Needs SBX_TEST_USERS_ACK.
#                           Not supported with SBX_PROFILE=combined (this installer keeps test users
#                           off there)
#   SBX_TEST_USERS_ACK      required with SBX_TEST_USERS: the literal i-know-this-is-not-for-production,
#                           the acknowledgement deploy/k8s/setup.sh asks for on --target ocp (the
#                           shared-cluster target): a stale export in the env file would quietly
#                           keep a password-gated login path alive, so the switch names its own risk
#   SBX_TEST_USERS_ENROLLED optional; unset or 1: also enrol test:1..SBX_TEST_USERS for the sandbox
#                           routes (SH_SANDBOX_TEST_USERS_ENROLLED, #1018), without naming each one
#                           in SBX_ALLOWED_SUBJECTS. On this profile ENROLLMENT IS THE LOGIN GATE:
#                           every holder of the shared secret gets a working account that may create
#                           and exec into sandboxes -- dev/test only. Needs SBX_TEST_USERS, exactly
#                           as the control plane refuses the flag without a count at boot (#1023)
#   SBX_TEMPLATES_FILE      required; JSON list [{id, worker, description, tools[, retired]}], every
#                           worker in SBX_WORKERS. With SBX_TEMPLATE_STORE=1 an entry may carry
#                           "retired": true once its worker was migrated to a store build and the
#                           control plane retired its build (host failover plan 5, D9 step 7;
#                           template-register.sh --retire-migrated): its worker must then leave
#                           SBX_WORKERS, so its attach token is revoked and its bundle deleted, and
#                           no SBX_EGRESS_HOSTS entry may list it; the entry stays in
#                           SH_SANDBOX_TEMPLATES, which the catalog compares. Refused without the store
#   SBX_WORKSPACE_FS_GIB    required; the KVM host's workspace filesystem size, for the disk check
#   SBX_LIFETIME_DAYS       optional; 1-30, default 7: the default idle lifetime of a sandbox, at
#                           most SBX_MAX_LIFETIME_DAYS
#   SBX_MAX_LIFETIME_DAYS   optional; 1-30 or off, default 30: the most an owner may pick for a
#                           sandbox's idle lifetime. Writing it (SH_SANDBOX_MAX_LIFETIME_SECONDS) turns idle
#                           lifetimes on in the control plane. Each worker's idle reclaim
#                           (SH_WORKSPACE_IDLE) is set to it plus two days; a change means
#                           reinstalling every host's workers (install-host.sh), and the run
#                           refuses unless SBX_ACK_HOSTS=1. A lowered maximum keeps the workers'
#                           idle at the highest the bundles hold (sandboxes keep the deadlines set
#                           under the old maximum) until SBX_LOWER_WORKSPACE_IDLE=1
#                           off: idle lifetimes stay off (no SH_SANDBOX_MAX_LIFETIME_SECONDS: the
#                           absolute lifetime) and the idle is SBX_LIFETIME_DAYS plus two days, as
#                           before (216h at 7 days): the way to take this setup.sh on an existing
#                           deployment before its hosts can be reinstalled. Set a number on the day
#                           you reinstall the hosts
#   SBX_LOWER_WORKSPACE_IDLE optional; unset or 1: write the shorter idle of a lowered maximum into
#                           the bundles (a host change: SBX_ACK_HOSTS=1). Set it only once the old
#                           maximum has passed since the run that lowered SBX_MAX_LIFETIME_DAYS or
#                           turned it off. Pass it on the command line for that one run; do not
#                           keep it in the env file (sourced with set -a): kept there, a later
#                           lowering skips the "kept" step and, with SBX_ACK_HOSTS=1 also in the
#                           file, writes the shorter idle at once
#   SBX_TOKEN_TTL_MINUTES   optional; 5-60, default 15: the sandbox token's lifetime
#   SBX_RETENTION_DAYS      optional; 1-90, default 14: how long a terminated sandbox stays listed
#   SBX_MAX_PER_SUBJECT, SBX_MAX_TOTAL   optional; live-sandbox quotas, default 3 and 40
#   SBX_MAX_INFLIGHT        optional; 1-8, default 2: Execs one sandbox may have in flight
#   SBX_MAX_CONCURRENT_CREATES  optional; a positive whole number: sandbox creates one control-plane
#                           replica runs at once before answering 503 server_busy (#1094). Unset,
#                           no key is written and the control plane's default (16) applies.
#   SBX_MODES_ALLOWED       optional; default per-exec,lease,lease+processes: the sandbox modes a
#                           user may pick, a comma list of per-exec, lease and lease+processes
#                           (lease-mode spec §8.1). Level 1 is allowed since the security review's
#                           §6 sign-off, level 2 since §7 (#844); a sandbox is still per-exec unless
#                           its owner picks a lease mode. per-exec alone turns lease mode off
#   SBX_IDLE_CEILING_S      optional; 300-86400, default 1800: the longest lease idle timeout an owner
#                           may set, in seconds. Also every worker bundle's SH_LEASE_IDLE_CEILING_S, so
#                           the control plane and the workers clamp alike; at least 300, the worker's
#                           default idle timeout, which it refuses to start above its ceiling
#   SBX_LEASE_CACHE_DROP_S  optional; 0-86400, default 30: how long a lease stays idle before its guest
#                           drops its clean page cache (#974), in seconds; 0 turns the drop off. Every
#                           worker bundle's SH_LEASE_CACHE_DROP_S; the control plane does not read it
#   SBX_LEASE_CACHE_DROP_CEILING_S optional; 30-86400, default 1800: the longest page-cache drop delay
#                           an owner may set (cacheDropS), in seconds. The control plane's
#                           SH_SANDBOX_CACHE_DROP_CEILING_S and every worker bundle's
#                           SH_LEASE_CACHE_DROP_CEILING_S, so both clamp alike
#   SBX_LEASE_FPR_ORDER     optional; 0-10, or kernel, default 4: the free-page reporting order a lease
#                           guest gets on its first request (#1314), in blocks of 2^order pages; 0
#                           returns 4 KiB blocks, kernel keeps the kernel's. Every worker bundle's
#                           SH_LEASE_FPR_ORDER; the control plane does not read it
#   SBX_LEASE_HINTS         optional; off, shadow or on, default off: what the workers do with
#                           lease hints. shadow advertises them, keeps per-session records and
#                           logs each hint, and never changes when a lease ends; on also ends a
#                           lease once every session on it is past its SBX_LEASE_TIMING deadline.
#                           Every worker bundle's SH_LEASE_HINTS, written only when not off; the
#                           control plane does not read it
#   SBX_LEASE_TIMING        optional, unset by default: the sessions' timing with
#                           SBX_LEASE_HINTS=on, e.g. after_turn:60,waiting:120 (format:
#                           SH_LEASE_TIMING in docs/reference/configuration.md). Every worker
#                           bundle's SH_LEASE_TIMING, written only when set
#   SBX_EGRESS_CREDENTIALS  optional; unset, 0 or 1 (SBX0.2b, spec §4.3). 1 turns on user-scoped egress
#                           credentials: the control plane's file store (a PVC) and credential routes,
#                           a KEK and one bearer per KVM host in the Secret sbx-egress, and an egress
#                           bundle per host. Unset or 0 changes nothing (a re-run is byte-identical);
#                           turning it off later leaves sbx-egress and the PVC in place
#   SBX_EGRESS_HOSTS        optional, with SBX_EGRESS_CREDENTIALS=1: kvm-a=sbx_default,sbx_py312;kvm-b=w3
#                           (host ids ^[a-z0-9][a-z0-9-]{0,30}$; every template worker, one listed in
#                           SBX_TEMPLATES_FILE, owned by exactly one host). A host in
#                           SBX_TEMPLATE_HOSTS may list no worker (kvm-a=): egress for the workers
#                           its agent installs. Unset: one host, kvm, owning every template worker
#   SBX_EGRESS_CREDENTIAL_TTL_SECONDS   optional; 5-300 (the control plane's default is 60)
#   SBX_STORAGE_CLASS       optional; the storageClassName written into every claim this deployment
#                           renders (the redis StatefulSet's volumeClaimTemplates, the template
#                           store's PVC (overridden by SBX_TEMPLATE_STORAGE_CLASS), the egress
#                           credential store's PVC, and combined's
#                           moca-credentials) -- for a cluster with NO default StorageClass, where
#                           each claim would otherwise pend until patched by hand. Fresh claims
#                           only: the class of anything that already exists is immutable (a redis
#                           StatefulSet's volumeClaimTemplates outright, a PVC's
#                           storageClassName once set -- the API allows only nil to set), so a run
#                           whose knob disagrees with what is live (a different class, or a class
#                           an earlier knob run applied while the knob is now unset: apply_stack's
#                           client-side apply of the overlay would DROP it by its three-way merge,
#                           from the StatefulSet's volumeClaimTemplates or from a claim; a class the
#                           cluster's default StorageClass filled in is kept) is refused before
#                           anything is applied (check_storage_class, on the StatefulSet and on
#                           every claim this run renders). To move a deployment onto the knob,
#                           keep SBX_STORAGE_CLASS at the live class; to change an existing one,
#                           kubectl delete sts redis --cascade=orphan first (the pod and the
#                           data-redis-0 claim survive; the re-run's StatefulSet adopts both),
#                           and delete any PVC whose class must change (its contents do not
#                           survive). A claim class the cluster's default StorageClass filled in
#                           (no SBX_STORAGE_CLASS run applied it) is left alone with the knob unset.
#                           With SBX_CREDENTIAL_STORE=vault there is no egress credential PVC to
#                           carry a class: the ciphertext is in Vault.
#   SBX_TEMPLATE_STORAGE_CLASS
#                           optional; a storage-class name, as SBX_STORAGE_CLASS: the class for the
#                           template store's claim alone (moca-sbx-templates). On a multi-zone
#                           cluster a class that binds Immediately provisions each claim in a fixed
#                           zone, so the store and the credentials claim can land in different
#                           zones and the second never attaches to the control plane's node; a
#                           WaitForFirstConsumer class binds each claim in the scheduling pod's
#                           zone. Unset: SBX_STORAGE_CLASS. Needs SBX_TEMPLATE_STORE=1 (or
#                           SBX_PROFILE=combined) and is checked like SBX_STORAGE_CLASS: a live
#                           claim carrying another class is refused, never changed in place.
#   SBX_CREDENTIAL_STORE    optional, with SBX_EGRESS_CREDENTIALS=1: file (default) or vault (moca#823).
#                           file is the PVC store as before. vault points the control plane at a Vault
#                           KV v2 instead -- no PVC and no Recreate, because the ciphertext is not on a
#                           volume -- and needs SBX_VAULT_ADDR. The KEK stays in the Secret sbx-egress
#                           either way: Vault holds only ciphertext, so the key that opens it must not
#                           live there. Switching an existing deployment does NOT migrate what the file
#                           store already holds (moca#823)
#   SBX_VAULT_ADDR          required with SBX_CREDENTIAL_STORE=vault: the Vault base URL, e.g.
#                           https://vault.internal:8200 (an absolute http(s) URL; a path is kept, for a
#                           Vault behind a reverse proxy under a sub-path)
#   SBX_VAULT_KV_MOUNT      optional, with vault: the KV v2 mount, default secret (v1 will not work)
#   SBX_VAULT_PATH          optional, with vault: the prefix under the mount, default moca/credentials
#   SBX_VAULT_NAMESPACE     optional, with vault: Vault Enterprise / HCP namespace. Unset: no namespace
#                           header. The control plane reads a short-lived token from a FILE
#                           (/run/vault/token, an in-memory volume a Vault Agent sidecar writes), never
#                           a static VAULT_TOKEN; adding that sidecar is deployment-specific (moca#823)
#   SBX_REDIS_IMAGE         optional; repository[:tag]@sha256:<digest>: the image Redis runs instead of the
#                           base's valkey/valkey:9-alpine. For a namespace whose data a Redis 7.4 wrote
#                           (RDB format 12, which Valkey 9 cannot read: its AOF load aborts), e.g.
#                           docker.io/redis:7-alpine@sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499
#                           (the pin before #670). Unset: the base's image, as before
#   SBX_TEMPLATE_STORE      optional; unset, 0 or 1 (template lifecycle spec §3.1, §7.2). 1 gives the
#                           control plane its template store: a PVC for SH_PROVENANCE_DIR (the
#                           template catalog and the provenance records; SBX_TEMPLATES_FILE is
#                           imported into it once, at the first start, and ignored after that), and
#                           with SBX_TEMPLATE_HOSTS the host agents' bearers. Unset or 0 changes
#                           nothing; turning it off leaves the PVC in place
#   SBX_TEMPLATE_AUTO_INSTALL optional; unset, 0 or 1 (template auto-install design §8.1). 1 needs
#                           SBX_TEMPLATE_STORE=1 and SBX_TEMPLATE_HOSTS: the control plane signs
#                           worker tokens and the relay checks them (SH_WORKER_TOKENS=1), and each
#                           host-agent bundle gets SBX_AGENT_INSTALL=1 and the workers' settings
#                           (worker-defaults.env, relay-ca.crt), so the host agent installs the
#                           template workers itself. Opt-in: turning it on also turns template
#                           creation off for every user without a memory allowance. Unset or 0: no
#                           SH_WORKER_TOKENS key (off; nothing restarts), and SBX_AGENT_INSTALL=0 in
#                           the bundles (operators install workers)
#   SBX_HOST_ACTIVE_LIMIT   optional, with SBX_TEMPLATE_STORE=1: each host-agent bundle's
#                           SBX_ACTIVE_LIMIT, the most template workers one host runs at once, 1-9999;
#                           default 8. An upper bound: placement also keeps starts within a host's
#                           memory. A host-agent.env with none runs no template worker at all
#   SBX_BUILD_VM_MEMORY_BOUND optional, with SBX_TEMPLATE_STORE=1: each host-agent bundle's
#                           BUILD_VM_MEMORY_BOUND (build-snapshot.sh's), required, auto or off;
#                           default required: a build whose VMs cannot be memory-bounded fails before
#                           any VM starts, rather than running unbounded with a warning (#1320). auto
#                           or off is the recorded way out, for example on a host being diagnosed
#   SBX_WORKER_TOKEN_TTL_S  optional, with SBX_TEMPLATE_AUTO_INSTALL=1: a worker token's lifetime in
#                           seconds, 3600-2592000 (SH_WORKER_TOKEN_TTL_SECONDS). Unset: the control
#                           plane's default, 604800 (7 days)
#   SBX_TEMPLATE_HOSTS      optional, with SBX_TEMPLATE_STORE=1: space-separated host ids
#                           (^[a-z0-9][a-z0-9-]{0,30}$) whose sbx-host-agent may build templates
#                           (template lifecycle spec §6.1); one bearer each in the Secret
#                           sbx-template-hosts, and a host-agent bundle each
#   SBX_TEMPLATE_POLICY_FILE optional, with SBX_TEMPLATE_STORE=1 (or SBX_PROFILE=combined; #1133): the
#                           template policy (GET/PUT /v1/policy: profiles, envelopes, registries,
#                           trusted gate records, quotas) as JSON, the bare policy or `mocactl sbx
#                           policy --json` output. Written at the end of the run through the control
#                           plane's own PUT /v1/policy, as a compare-and-set on the digest just read
#                           (?expect=), with the installer bearer SH_INSTALLER_TOKEN (below) instead
#                           of a login: so a widening needs no identity provider. A file that is not
#                           one JSON object with a schema string and a profiles object is refused
#                           before anything is applied; the rest is the control plane's to check, at
#                           the write (nothing is written if it refuses). The run prints what the file
#                           changes (a diff of the stored policy and the file), the control plane's
#                           verdict on the write (POST /v1/policy/dry-run: a write it refuses is not
#                           tried) and the new digest; a file equal to the stored policy writes
#                           nothing. The digest it wrote is kept in the ConfigMap sbx-policy-applied,
#                           with who ran the run (kubectl auth whoami) and when (UTC): a stored
#                           policy this script did not write last (an admin's policy or quota write
#                           through the API since, or a store this script never wrote a policy to) is
#                           not replaced, the diff shown, unless SBX_ACK_POLICY=1. A new template store (no moca-sbx-templates claim
#                           before the run) holds the image's default, which the file replaces as is.
#                           Unset: no policy call, and nothing else changes
#   SBX_ACK_POLICY          optional, with SBX_TEMPLATE_POLICY_FILE; unset or 1: let the file replace a
#                           stored policy this script did not write last, per-subject quota overrides
#                           (quotaBySubject) included. Pass it on the command line for that one run,
#                           after reading the diff; kept in the env file, the next run would replace any
#                           admin change made through the API since (with a warning, not a refusal)
#   SBX_WORKSPACE_IMAGE_MB  optional; default 2048, at most 65536. NOT a worker's workspace size: that
#                           is each snapshot's own drive (build-snapshot.sh --workspace-mb, default
#                           2048, recorded as workspace_mb), which install-host.sh sets as the
#                           worker's SH_WORKSPACE_IMAGE_MB. Here it is only the per-sandbox size the
#                           disk check below assumes, and the legacy SH_WORKSPACE_IMAGE_MB line of
#                           each worker bundle, which install-host.sh logs and ignores if it differs
#   SBX_RELEASE_CONTROL     optional; unset, 0 or 1 (#338). Unset or 1 (the default since #879) turns
#                           on the relay's control listener (deploy/k8s/base/relay-release-control):
#                           the control plane releases an ended sandbox's workspace on its worker at
#                           its delete and when the janitor's sweep first sees it expired, and a
#                           deleted session's on combined, instead of leaving it to the worker's idle
#                           reclaim. The release also frees the run's standby VMs and their memory
#                           booking at once, not at StandbyIdle (#879). Its release-only bearer,
#                           MOCA_RELAY_RELEASE_TOKEN, is generated once and kept in the Secret
#                           moca-relay-release, apart from every other Secret, and is in both pods'
#                           hashes. 0: no Secret and no listener, and the relay, its hash, Services
#                           and NetworkPolicies are as before the listener. The control plane's
#                           credentials volume names moca-relay-release as an optional source
#                           (mounted only when the Secret exists) whatever the switch, a one-time
#                           change that rolls the control plane with the release that brings it.
#                           Turning it off later leaves moca-relay-release in place
#   SBX_PROFILE             optional; sandbox (default) or combined. combined renders
#                           deploy/k8s/overlays/ocp-combined instead of ocp-sbx: one control plane on
#                           the combined route profile serving Moca Pi sessions (the supervisor and its
#                           Route, SBX_MOCA_HOST) beside sandboxes (combined control plane design §3.6).
#                           It turns the template store on, keeps the harness's exec token in moca-relay,
#                           and adds the harness's keys to moca-mu1 (SH_SESSION_TOKEN_PUBLIC_KEYS,
#                           SH_CREDENTIAL_KEK, SH_EXCHANGE_TOKEN). Egress credentials are refused with it
#                           (both would mount a KEK). Its namespace must be another than a sandbox one's:
#                           a namespace whose moca-mu1 holds SH_JANITOR_TOKEN but no SH_EXCHANGE_TOKEN, or
#                           that has the sbx-api Route, is refused, before anything is applied
#   SBX_CONVERT_TO_COMBINED optional; 1 turns that refusal off, to convert an SBX0 namespace on purpose
#   SBX_MOCA_HOST           required with SBX_PROFILE=combined: the supervisor Route's host (Moca Pi turns);
#                           SBX_MOCA_TLS_{CERT,KEY} its certificate, otherwise self-signed
#   SBX_SANDBOX_IMAGE       required with SBX_PROFILE=combined, pinned by digest: the in-cluster container
#                           sandbox's image (moca-remote-worker); SBX_SANDBOX_REPLICAS, default 0
#   SBX_{ATTACH,EXEC,API}_TLS_{CERT,KEY}   optional; otherwise self-signed (attach, exec) or the
#                           router's default certificate (API)
#   SBX_JANITOR_WAIT_MINUTES optional; default max(60, SBX_TOKEN_TTL_MINUTES + 5): how long after a
#                           sandbox ends the host janitor frees its workspace. Must exceed the token
#                           lifetime plus the relay's 30 s leeway (spec §8.1, §8.3), and, when
#                           SBX_MODES_ALLOWED names a lease mode (the default), that plus
#                           SBX_IDLE_CEILING_S too: left unset, it is raised to the first whole
#                           minute past that bound (#844); set explicitly, a shorter one is refused
#   SBX_API_CA_FILE         optional; a PEM CA the janitor trusts for the API Route, when that Route's
#                           certificate (the router's default, say) is not publicly trusted
#   SBX_CP_MEMORY_MI        optional; the control plane's memory limit in MiB, 512-16384 (unset: the base's
#                           512Mi, request 256Mi). Set, its request becomes half the limit, and Node's heap
#                           ceiling is pinned in NODE_OPTIONS (--max-old-space-size=SBX_CP_HEAP_MI). Unset,
#                           the image's entrypoint sets the ceiling to three quarters of the limit (#1094);
#                           a ceiling pinned in NODE_OPTIONS wins over it. In no settings hash, but the pod
#                           template changes, so the apply rolls the control plane (one replica: a quiet
#                           window)
#   SBX_CP_HEAP_MI          optional, with SBX_CP_MEMORY_MI only; default three quarters of it, at least 256
#                           and at most three quarters of the limit (heap <= limit * 3 / 4, whole MiB: the
#                           entrypoint's rule; the quarter left is Node's own memory outside the heap)
#
# The installer token (SH_INSTALLER_TOKEN, in moca-mu1): generated once and kept, like the janitor's.
# A static operator bearer for the members API -- GET/PUT/DELETE /v1/subjects and its roles routes,
# and nothing else: it cannot create sessions, run sandboxes or touch credentials. It acts as the
# synthetic subject `installer` with the admin role, so automation (an enrollment sync, say) needs
# no login and no refresh tokens. Read it from the Secret (kubectl get secret moca-mu1 -o
# jsonpath='{.data.SH_INSTALLER_TOKEN}' | base64 -d); rotate it by deleting the key and re-running
# (the control plane rolls: moca-mu1 is in its settings hash). Refused everywhere when the key is
# absent.
# SBX_TEMPLATE_POLICY_FILE (#1133) writes the policy with the installer token, which the policy
# routes take as a settings admin: this script reads it from moca-mu1 and presents it over `kubectl
# exec` to the control plane's own port, on stdin, so no Route, CA or login is involved. The policy
# records of those writes name the subject `installer`, as enrollment automation's do;
# sbx-policy-applied (who ran the run, and when) tells them apart.
# SBX_CLIENTS, increment 1a's static client tokens, is gone and refused.
#
# Re-runnable: every token, password, key and certificate is generated once and kept. A worker
# dropped from SBX_WORKERS has its token revoked and its bundle deleted; the relay reads worker
# tokens on each attach, so that acts at once. Both pods read everything else only at boot, so the
# generated overlay stamps a hash on each pod template, over what that pod reads (the control
# plane's over every setting it reads and the public keyset; the relay's over its own settings and
# the keyset), and a change rolls the pods that read it. Secret values never reach argv or the log: they travel through jq's
# environment or a builtin printf into a pipe, and messages name keys only.
#
# Writes deploy/sbx/.generated/: the applied overlay, workers/<id>/ (worker.env [+ relay-ca.crt],
# for deploy/sbx/install-host.sh on the KVM host), janitor/ (janitor.env, janitor.token
# [+ api-ca.crt], for install-host.sh --janitor) and, with SBX_EGRESS_CREDENTIALS=1, egress/<host id>/
# (egress.env, egress.token [+ api-ca.crt], for install-host.sh --egress). Copy each bundle straight to its host and delete
# the copy. With SBX_TEMPLATE_STORE=1 and SBX_TEMPLATE_HOSTS, also host-agent/<host id>/
# (host-agent.env, host-agent.token [+ api-ca.crt]) for deploy/sbx/host-agent.sh (docs/operate/sandbox-service/template-hosts.md). Users log in with `mocactl sbx login`; nothing here is handed to them. With
# SBX_PROFILE=combined all of it goes to deploy/sbx/.generated-<SBX_NAMESPACE>/ instead, with
# moca-ca.crt (the supervisor Route's self-signed certificate, the CA its clients trust, e.g.
# NODE_EXTRA_CA_CERTS) beside the other CAs.
set -euo pipefail

SBX_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GEN="$SBX_DIR/.generated"
OVERLAY_REL=../../k8s/overlays/ocp-sbx # from $GEN; ocp-combined with SBX_PROFILE=combined (validate)
# GEN is .generated-<namespace> with SBX_PROFILE=combined (validate), at the same depth, so OVERLAY_REL holds.
API_ROUTE='sbx-api'
HOSTS_TO_REINSTALL='' # workers whose SH_WORKSPACE_IDLE or SH_LEASE_IDLE_CEILING_S this run changes
REINSTALL_SETTINGS='' # which of them changed, for write_bundles' last warning (check_host_*)
IDLE_LOWERED_FROM_DAYS='' # set when this run lowers SH_WORKSPACE_IDLE: the old maximum, in days (check_host_idle)
IDLE_LOWERED_BY='the run that lowered SBX_MAX_LIFETIME_DAYS' # since when the old maximum must have passed
IDLE_KEPT='' # set when this run keeps SH_WORKSPACE_IDLE above what its maximum gives (check_host_idle)

log() { printf '==> %s\n' "$*" >&2; }
die() { echo "deploy/sbx/setup.sh: $*" >&2; exit 1; }
kc() { kubectl "$@"; }

# parse_args (--env-file), WORKER_RE and NS_RE, shared with status.sh.
USAGE='setup.sh [--env-file FILE]'
# shellcheck source=deploy/sbx/lib.sh
. "$SBX_DIR/lib.sh"
# valid_lease_timing and LEASE_TIMING_RULE, shared with install-host.sh.
# shellcheck source=deploy/sbx/lease-timing.sh
. "$SBX_DIR/lease-timing.sh"

# The control plane's SUBJECT_RE (packages/control-plane/src/identity.ts): github:<numeric id>,
# oidc:<provider sub> (the sub per OIDC_SUB_PATTERN), or test:<n> (ADR-0045). The member routes'
# MEMBER_SUBJECT_RE admits only the first two — a test user is enrolled by configuration, never
# through the API (#701) — but the settings lists themselves are read as written: identity.ts
# enrols a test user named in SH_ALLOWED_SUBJECTS and gives one named in SH_ADMIN_SUBJECTS the
# admin role, so both lists here may name a test:<n> SBX_TEST_USERS mints (the count bounds
# each n below). A comma list of any of the three forms, no spaces.
# Locale-proof classes, not [0-9]/[A-Za-z0-9] ranges: the same UTF-8-collation bug class as the
# [!-~] fix below (a range can misbehave where a POSIX class cannot). test:<n> takes the count's
# own bound (1..1000, as SBX_TEST_USERS below), so a longer digit run is a grammar refusal
# before any shell arithmetic could wrap it.
GITHUB_SUBJECT='github:[[:digit:]]+'
OIDC_SUBJECT='oidc:[[:alnum:]][[:alnum:]._@+-]{0,127}'
TEST_SUBJECT='test:([1-9][[:digit:]]{0,2}|1000)'
SUBJECTS_RE="^($GITHUB_SUBJECT|$OIDC_SUBJECT|$TEST_SUBJECT)(,($GITHUB_SUBJECT|$OIDC_SUBJECT|$TEST_SUBJECT))*$"
# Positive whole numbers. The disk check multiplies SBX_MAX_TOTAL x SBX_WORKSPACE_IMAGE_MB x 10 and
# SBX_WORKSPACE_FS_GIB x 1024 x 8 in 64-bit shell arithmetic: six digits for the factors of the first
# (< 10^13) and nine for the filesystem size (< 10^13) keep both far from wrapping.
COUNT6_RE='^[1-9][0-9]{0,5}$'
# #907: a Firecracker guest restored from a snapshot keeps the workspace drive size its vmstate recorded,
# so it cannot mount a larger image. The drive is a per-build property of each snapshot
# (deploy/microvm/build-snapshot.sh --workspace-mb, default 2048, recorded as workspace_mb), and
# install-host.sh sets each worker's SH_WORKSPACE_IMAGE_MB from it. setup.sh sees no snapshot, so it
# neither caps nor decides a worker's size: SBX_WORKSPACE_IMAGE_MB is only bounded by the largest drive
# build-snapshot.sh makes (deploy/sbx/tests/setup.test.sh checks the two agree).
SNAPSHOT_WORKSPACE_MAX_MB=65536
COUNT9_RE='^[1-9][0-9]{0,8}$'
HOST_RE='^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$'
MODE_RE='(per-exec|lease|lease\+processes)'
MODES_RE="^$MODE_RE(,$MODE_RE)*\$"

validate() {
  [[ -z "${SBX_CLIENTS:-}" ]] ||
    die 'SBX_CLIENTS was increment 1a (static client tokens) and is gone: unset it; users now run `mocactl sbx login`'
  [[ "${SBX_NAMESPACE:-}" =~ $NS_RE ]] || die 'SBX_NAMESPACE is required and must be a namespace name'
  # Combined: its own generated folder, so a run from a checkout that also deploys an SBX0 namespace
  # never rewrites that one's overlay, CAs or bundles (it would delete worker bundles it does not list,
  # and rewrite a host-agent bundle with another namespace's token). Before check_host_idle reads it.
  [[ "${SBX_PROFILE:-sandbox}" != combined ]] || GEN="$SBX_DIR/.generated-$SBX_NAMESPACE"
  [[ "${SBX_ATTACH_HOST:-}" =~ $HOST_RE ]] || die 'SBX_ATTACH_HOST is required and must be a DNS name'
  [[ "${SBX_EXEC_HOST:-}" =~ $HOST_RE ]] || die 'SBX_EXEC_HOST is required and must be a DNS name'
  [[ "$SBX_ATTACH_HOST" != "$SBX_EXEC_HOST" ]] || die 'SBX_ATTACH_HOST and SBX_EXEC_HOST must differ (one certificate each)'
  [[ -n "${SBX_IMAGE:-}" && "$SBX_IMAGE" != *[[:space:]]* ]] || die 'SBX_IMAGE is required (the relay image)'
  [[ -z "${SBX_REDIS_IMAGE:-}" || "$SBX_REDIS_IMAGE" =~ ^[^[:space:]@]+@sha256:[0-9a-f]{64}$ ]] ||
    die 'SBX_REDIS_IMAGE must be pinned by digest: repository[:tag]@sha256:<64 hex>'
  # A StorageClass name is a DNS label with dots (lower-case alphanumerics, "-" and "."), per the
  # API's own validation; refusing anything else here names the typo before a pend does.
  [[ -z "${SBX_STORAGE_CLASS:-}" || "$SBX_STORAGE_CLASS" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] ||
    die "SBX_STORAGE_CLASS must be a storage class name (lower-case alphanumerics, '-' and '.'), got '$SBX_STORAGE_CLASS'"
  [[ -z "${SBX_TEMPLATE_STORAGE_CLASS:-}" || "$SBX_TEMPLATE_STORAGE_CLASS" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] ||
    die "SBX_TEMPLATE_STORAGE_CLASS must be a storage class name (lower-case alphanumerics, '-' and '.'), got '$SBX_TEMPLATE_STORAGE_CLASS'"
  # The control plane's memory (#1331). No leading zero, so the arithmetic never reads octal.
  if [[ -n "${SBX_CP_MEMORY_MI:-}" ]]; then
    [[ "$SBX_CP_MEMORY_MI" =~ ^[1-9][0-9]{2,4}$ ]] && ((SBX_CP_MEMORY_MI >= 512 && SBX_CP_MEMORY_MI <= 16384)) ||
      die "SBX_CP_MEMORY_MI must be the control plane's memory limit in MiB, 512-16384, got '$SBX_CP_MEMORY_MI'"
    : "${SBX_CP_HEAP_MI:=$((SBX_CP_MEMORY_MI * 3 / 4))}"
    # At most three quarters of the limit, inclusive, the entrypoint's own rule
    # (scripts/node-heap-entrypoint.sh): a quarter stays outside the heap for V8's off-heap memory,
    # native buffers and spawned helpers. The default sits exactly on it; 256 is the floor.
    [[ "$SBX_CP_HEAP_MI" =~ ^[1-9][0-9]{2,4}$ ]] && ((SBX_CP_HEAP_MI >= 256 && SBX_CP_HEAP_MI <= SBX_CP_MEMORY_MI * 3 / 4)) ||
      die "SBX_CP_HEAP_MI must be at least 256 and at most three quarters of SBX_CP_MEMORY_MI ($SBX_CP_MEMORY_MI), $((SBX_CP_MEMORY_MI * 3 / 4)) MiB (heap <= limit * 3 / 4, the entrypoint's rule: a quarter stays outside the heap), got '$SBX_CP_HEAP_MI'"
  else
    [[ -z "${SBX_CP_HEAP_MI:-}" ]] || die 'SBX_CP_HEAP_MI needs SBX_CP_MEMORY_MI (the limit it must stay under)'
  fi
  [[ -n "${SBX_WORKERS:-}" ]] || die 'SBX_WORKERS is required: the template worker ids, space-separated'
  local seen=' ' w
  for w in $SBX_WORKERS; do
    [[ "$w" =~ $WORKER_RE ]] || die "worker id '$w' must match $WORKER_RE (the relay looks it up by name)"
    [[ "$w" != DIR ]] || die "worker id 'DIR' is reserved (SH_RELAY_TOKEN_DIR)"
    [[ "$seen" != *" $w "* ]] || die "worker id '$w' is listed twice"
    seen+="$w "
  done
  # One space between ids from here on: every later membership test (" $SBX_WORKERS " == *" $k "*)
  # matches spaces only, so a newline- or tab-separated list would read every id as stale and revoke it.
  # shellcheck disable=SC2086 # split on any whitespace; the ids are validated identifiers
  SBX_WORKERS="$(printf '%s ' $SBX_WORKERS)"
  SBX_WORKERS="${SBX_WORKERS% }"
  # A whitespace-only list normalises to nothing, and would revoke every worker token.
  [[ -n "$SBX_WORKERS" ]] || die 'SBX_WORKERS is required: the template worker ids, space-separated (it holds only whitespace)'

  [[ "${SBX_API_HOST:-}" =~ $HOST_RE ]] || die 'SBX_API_HOST is required and must be a DNS name'
  [[ "$SBX_API_HOST" != "$SBX_ATTACH_HOST" && "$SBX_API_HOST" != "$SBX_EXEC_HOST" ]] ||
    die 'SBX_API_HOST must differ from the attach and exec hosts'
  SBX_IDENTITY_PROVIDER="${SBX_IDENTITY_PROVIDER:-github}"
  [[ "$SBX_IDENTITY_PROVIDER" == github || "$SBX_IDENTITY_PROVIDER" == oidc ]] ||
    die "SBX_IDENTITY_PROVIDER must be exactly 'github' or 'oidc' (got '$SBX_IDENTITY_PROVIDER')"
  if [[ "$SBX_IDENTITY_PROVIDER" == github ]]; then
    [[ "${SBX_GITHUB_CLIENT_ID:-}" =~ ^[A-Za-z0-9._-]+$ ]] ||
      die 'SBX_GITHUB_CLIENT_ID is required with SBX_IDENTITY_PROVIDER=github (the GitHub OAuth app for device-flow login)'
    # The two oidc-only knobs (#937) are written only with oidc: say so rather than drop them silently.
    local gv
    for gv in SBX_TRUSTED_PROXY_HOPS SBX_OIDC_MAX_PENDING_PER_SOURCE; do
      [[ -z "${!gv:-}" ]] || log "WARNING: $gv is set but ignored: the identity provider is github"
    done
  else
    # The base's env wiring reads all four from moca-settings; the client secret never does (it is
    # a file under CREDENTIALS_DIRECTORY, projected from the moca-oidc Secret the operator creates).
    local ov
    for ov in SBX_OIDC_ISSUER SBX_OIDC_CLIENT_ID SBX_OIDC_REDIRECT_URI; do
      [[ -n "${!ov:-}" ]] || die "$ov is required with SBX_IDENTITY_PROVIDER=oidc"
    done
    # The control plane refuses to BOOT on anything but a whole number, so a typo is refused here.
    for ov in SBX_TRUSTED_PROXY_HOPS SBX_OIDC_MAX_PENDING_PER_SOURCE; do
      [[ -z "${!ov:-}" || "${!ov}" =~ ^(0|[1-9][0-9]{0,5})$ ]] ||
        die "$ov must be a whole number, 0 to 6 digits (empty: the default), got '${!ov}'"
    done
    # A group without its claim would be refused by the control plane at boot; refuse it here,
    # before anything applies (and name the claim's shape while at it: a printable token, no
    # spaces — a group or claim name with a space is a typo).
    if [[ -n "${SBX_OIDC_ENROLL_GROUP:-}" ]]; then
      [[ -n "${SBX_OIDC_GROUP_CLAIM:-}" ]] ||
        die 'SBX_OIDC_ENROLL_GROUP needs SBX_OIDC_GROUP_CLAIM (the id_token claim carrying the groups; w3id emits groups2)'
      for gv in SBX_OIDC_GROUP_CLAIM SBX_OIDC_ENROLL_GROUP; do
        [[ -z "${!gv:-}" || "${!gv}" =~ ^[[:graph:]]+$ ]] ||
          die "$gv must be a single printable token, no spaces (got '${!gv}')"
      done
    fi
  fi
  [[ "${SBX_ALLOWED_SUBJECTS:-}" =~ $SUBJECTS_RE ]] ||
    die 'SBX_ALLOWED_SUBJECTS is required: comma-separated github:<numeric id>, oidc:<provider sub> or test:<n> (with SBX_TEST_USERS), no spaces'
  [[ -z "${SBX_ADMIN_SUBJECTS:-}" || "$SBX_ADMIN_SUBJECTS" =~ $SUBJECTS_RE ]] ||
    die 'SBX_ADMIN_SUBJECTS must be comma-separated github:<numeric id>, oidc:<provider sub> or test:<n> (with SBX_TEST_USERS), no spaces'

  # ADR-0045 test users (SBX_TEST_USERS, SBX_TEST_USERS_ENROLLED). Sets TEST_USERS and
  # TEST_USERS_ENROLLED. identity.ts caps the count (TEST_USERS_MAX=1000) and the control plane
  # reads the enrollment flag as exactly 'true'; the shell refuses near-misses first, so a typo
  # cannot enrol a thousand subjects and a dead flag cannot come up looking configured.
  TEST_USERS="${SBX_TEST_USERS:-0}"
  [[ "$TEST_USERS" =~ ^(0|[1-9][0-9]{0,2}|1000)$ ]] ||
    die "SBX_TEST_USERS must be a whole number of users, 0-1000 (got '$TEST_USERS')"
  case "${SBX_TEST_USERS_ENROLLED:-}" in
    '') TEST_USERS_ENROLLED='' ;;
    1) TEST_USERS_ENROLLED=1 ;;
    *) die "SBX_TEST_USERS_ENROLLED must be unset or 1 (got '$SBX_TEST_USERS_ENROLLED')" ;;
  esac
  # The same refusal the control plane makes at boot (#1023): the flag without a count enrols a
  # range nobody can log in as, a silently dead setting.
  [[ -z "$TEST_USERS_ENROLLED" || "$TEST_USERS" -gt 0 ]] ||
    die 'SBX_TEST_USERS_ENROLLED needs SBX_TEST_USERS: no test user could log in to use the sandboxes it enrols'
  # The acknowledgement deploy/k8s/setup.sh asks for on --target ocp, the shared-cluster target:
  # this installer's every target is one. A stale export in the env file would quietly keep a
  # password-gated login path alive, so the switch names its own risk.
  if [[ "$TEST_USERS" -gt 0 && "${SBX_TEST_USERS_ACK:-}" != 'i-know-this-is-not-for-production' ]]; then
    die "SBX_TEST_USERS=$TEST_USERS: test users are a dev/test feature and this is a shared-cluster deployment. Re-run with SBX_TEST_USERS_ACK=i-know-this-is-not-for-production to confirm, or SBX_TEST_USERS= (or unset) to turn them off"
  fi
  # A test:<n> in either subjects list must name a login SBX_TEST_USERS mints: the control
  # plane takes both settings as written (identity.ts enrols a listed test user from
  # SH_ALLOWED_SUBJECTS and gives one in SH_ADMIN_SUBJECTS the admin role), so a number the
  # count does not mint would silently configure a subject no login can ever be — refuse it
  # here, before anything applies. SBX_ADMIN_SUBJECTS is optional, so it is read through the
  # same default the rest of the file uses, never bare (set -u).
  LIST_NAMES_TEST=false
  admin_subjects="${SBX_ADMIN_SUBJECTS:-}"
  if [[ "${SBX_ALLOWED_SUBJECTS:-}" == *test:* || "$admin_subjects" == *test:* ]]; then
    LIST_NAMES_TEST=true
    [[ "$TEST_USERS" -gt 0 ]] ||
      die 'a test:<n> subject in SBX_ALLOWED_SUBJECTS or SBX_ADMIN_SUBJECTS needs SBX_TEST_USERS'
    for s in ${SBX_ALLOWED_SUBJECTS//,/ } ${admin_subjects//,/ }; do
      # the grammar has already bounded the digit run to the count's own range, so the
      # arithmetic below cannot wrap
      [[ "$s" =~ ^test:([[:digit:]]+)$ ]] || continue
      (( BASH_REMATCH[1] >= 1 && BASH_REMATCH[1] <= TEST_USERS )) ||
        die "subject $s is outside SBX_TEST_USERS=1..$TEST_USERS"
    done
  fi
  # And the other direction, which the control plane also refuses at boot (sandboxProfileConfig):
  # on the sandbox profile enrollment is the login gate, and with neither this flag nor a
  # bounded test:<n> in a settings list (the check above) nothing enrols the range, so such a
  # count installs a stack whose control plane crash-loops. A list-named test user counts as
  # an enrolment: the control plane's boot guard passes on namesEnrolledTestUser of either
  # list, and onAllowList admits the named subject at login. Refuse it here, before anything
  # applies, rather than report success and leave wait_ready to time out.
  # After the acknowledgement: the risk gate speaks first, then the configuration it gates.
  [[ "$TEST_USERS" -eq 0 || -n "$TEST_USERS_ENROLLED" || "$LIST_NAMES_TEST" == true ]] ||
    die "SBX_TEST_USERS=$TEST_USERS needs SBX_TEST_USERS_ENROLLED=1, or a test:<n> subject in SBX_ALLOWED_SUBJECTS or SBX_ADMIN_SUBJECTS: on the sandbox profile enrollment is the login gate, and the control plane refuses a count nothing enrols"
  if [[ -n "$TEST_USERS_ENROLLED" ]]; then
    log "WARNING: SBX_TEST_USERS_ENROLLED=1: test:1..test:$TEST_USERS may log in and use sandboxes (dev/test only, ADR-0045)"
  fi

  : "${SBX_LIFETIME_DAYS:=7}" "${SBX_MAX_LIFETIME_DAYS:=30}" "${SBX_MAX_PER_SUBJECT:=3}" "${SBX_MAX_TOTAL:=40}" "${SBX_MAX_INFLIGHT:=2}"
  : "${SBX_WORKSPACE_IMAGE_MB:=2048}" "${SBX_TOKEN_TTL_MINUTES:=15}" "${SBX_RETENTION_DAYS:=14}"
  : "${SBX_MODES_ALLOWED:=per-exec,lease,lease+processes}" "${SBX_IDLE_CEILING_S:=1800}" "${SBX_LEASE_CACHE_DROP_S:=30}"
  : "${SBX_LEASE_CACHE_DROP_CEILING_S:=1800}" "${SBX_LEASE_FPR_ORDER:=4}" "${SBX_LEASE_HINTS:=off}"
  [[ "$SBX_LIFETIME_DAYS" =~ ^([1-9]|[12][0-9]|30)$ ]] || die 'SBX_LIFETIME_DAYS must be a whole number of days, 1-30'
  [[ "$SBX_MAX_LIFETIME_DAYS" =~ ^([1-9]|[12][0-9]|30|off)$ ]] ||
    die 'SBX_MAX_LIFETIME_DAYS must be a whole number of days, 1-30, or off'
  [[ "$SBX_MAX_LIFETIME_DAYS" == off ]] || ((SBX_LIFETIME_DAYS <= SBX_MAX_LIFETIME_DAYS)) ||
    die 'SBX_LIFETIME_DAYS must not exceed SBX_MAX_LIFETIME_DAYS'
  [[ -z "${SBX_LOWER_WORKSPACE_IDLE:-}" || "$SBX_LOWER_WORKSPACE_IDLE" == 1 ]] ||
    die 'SBX_LOWER_WORKSPACE_IDLE must be unset or 1'
  [[ "$SBX_TOKEN_TTL_MINUTES" =~ ^([5-9]|[1-5][0-9]|60)$ ]] || die 'SBX_TOKEN_TTL_MINUTES must be a whole number of minutes, 5-60'
  [[ "$SBX_RETENTION_DAYS" =~ ^([1-9]|[1-8][0-9]|90)$ ]] || die 'SBX_RETENTION_DAYS must be a whole number of days, 1-90'
  TOKEN_TTL_S=$((SBX_TOKEN_TTL_MINUTES * 60))
  RETENTION_S=$((SBX_RETENTION_DAYS * 86400))
  # The janitor frees a terminated sandbox's workspace only once its last token has expired: no Exec
  # outlives its token (spec §3.6), so the wait must exceed the lifetime plus the relay's 30 s
  # leeway (§8.1). The default keeps a margin at the longest lifetime (60 min -> 65 min).
  local wait_default=$((SBX_TOKEN_TTL_MINUTES + 5)) wait_given="${SBX_JANITOR_WAIT_MINUTES:-}"
  ((wait_default >= 60)) || wait_default=60
  : "${SBX_JANITOR_WAIT_MINUTES:=$wait_default}"
  [[ "$SBX_JANITOR_WAIT_MINUTES" =~ $COUNT6_RE ]] ||
    die 'SBX_JANITOR_WAIT_MINUTES must be a positive whole number of minutes (at most six digits)'
  JANITOR_AGE_S=$((SBX_JANITOR_WAIT_MINUTES * 60))
  ((JANITOR_AGE_S > TOKEN_TTL_S + 30)) ||
    die "SBX_JANITOR_WAIT_MINUTES ($JANITOR_AGE_S s) must exceed the token lifetime plus the 30 s leeway ($((TOKEN_TTL_S + 30)) s): the janitor would free a workspace a still-valid token can reach"
  [[ -z "${SBX_API_CA_FILE:-}" ]] || { [[ -f "$SBX_API_CA_FILE" && -r "$SBX_API_CA_FILE" ]] && grep -q -- '-----BEGIN CERTIFICATE-----' "$SBX_API_CA_FILE"; } ||
    die 'SBX_API_CA_FILE must name a readable PEM certificate file (the CA the janitor trusts for the API Route)'
  [[ "$SBX_MAX_INFLIGHT" =~ ^[1-8]$ ]] || die 'SBX_MAX_INFLIGHT must be 1-8'
  # The control plane's modesAllowedFromEnv names, with no spaces; it refuses to boot on any other.
  [[ "$SBX_MODES_ALLOWED" =~ $MODES_RE ]] ||
    die 'SBX_MODES_ALLOWED must be a comma list of per-exec, lease and lease+processes, no spaces'
  # The control plane's floor is 30 s, but the same value is the workers' SH_LEASE_IDLE_CEILING_S, and
  # a worker refuses to start with a ceiling below its default idle timeout, 300 s.
  # At most a day: the janitor's wait must outlast it when a lease mode is allowed (below).
  [[ "$SBX_IDLE_CEILING_S" =~ $COUNT6_RE ]] && ((SBX_IDLE_CEILING_S >= 300 && SBX_IDLE_CEILING_S <= 86400)) ||
    die "SBX_IDLE_CEILING_S must be a whole number of seconds, 300-86400 (a worker's ceiling must be at least its default idle timeout, 300 s)"
  # microvm-worker's own bounds (vmpool.MaxLeaseCacheDrop); no leading zero, so the bundle compares
  # as a string in check_host_value.
  [[ "$SBX_LEASE_CACHE_DROP_S" =~ ^(0|[1-9][0-9]{0,4})$ ]] && ((SBX_LEASE_CACHE_DROP_S <= 86400)) ||
    die 'SBX_LEASE_CACHE_DROP_S must be a whole number of seconds, 0 (off) to 86400'
  # The control plane's and microvm-worker's bounds alike: an owner's floor, 30 s, to a day.
  [[ "$SBX_LEASE_CACHE_DROP_CEILING_S" =~ ^[1-9][0-9]{0,4}$ ]] &&
    ((SBX_LEASE_CACHE_DROP_CEILING_S >= 30 && SBX_LEASE_CACHE_DROP_CEILING_S <= 86400)) ||
    die 'SBX_LEASE_CACHE_DROP_CEILING_S must be a whole number of seconds, 30-86400'
  # microvm-worker's bounds (vmpool.MaxLeaseFPROrder): 0 is an order, and kernel leaves the kernel's.
  # No leading zero, so the bundle compares as a string in check_host_value.
  [[ "$SBX_LEASE_FPR_ORDER" == kernel || "$SBX_LEASE_FPR_ORDER" =~ ^(0|[1-9]|10)$ ]] ||
    die 'SBX_LEASE_FPR_ORDER must be a page order from 0 to 10, or kernel'
  [[ "$SBX_LEASE_HINTS" =~ ^(off|shadow|on)$ ]] || die 'SBX_LEASE_HINTS must be off, shadow or on'
  [[ -z "${SBX_LEASE_TIMING:-}" ]] || valid_lease_timing "$SBX_LEASE_TIMING" ||
    die "SBX_LEASE_TIMING must be $LEASE_TIMING_RULE (after_turn:60,waiting:120)"
  # Accepted, so a setting can be staged.
  [[ -z "${SBX_LEASE_TIMING:-}" || "$SBX_LEASE_HINTS" == on ]] ||
    log 'WARNING: SBX_LEASE_TIMING has no effect unless SBX_LEASE_HINTS=on'
  # The bundles' SH_LEASE_HINTS and SH_LEASE_TIMING lines: none for off or unset, the workers'
  # default.
  LEASE_HINTS_LINE=''
  [[ "$SBX_LEASE_HINTS" == off ]] || LEASE_HINTS_LINE="SH_LEASE_HINTS=$SBX_LEASE_HINTS"$'\n'
  [[ -z "${SBX_LEASE_TIMING:-}" ]] || LEASE_HINTS_LINE+="SH_LEASE_TIMING=$SBX_LEASE_TIMING"$'\n'
  # A token minted just before a delete reaches the sandbox for its lifetime plus the relay's 30 s
  # leeway, and each Exec it sends restarts the lease's idle clock, so a lease can stay live that long
  # plus the idle timeout. The janitor must not free the workspace (and its lease state file) under
  # a lease still running: its wait must exceed all three (vmpool's retireLeaseState relies on it).
  if [[ "$SBX_MODES_ALLOWED" == *lease* ]]; then
    local lease_live_s=$((TOKEN_TTL_S + 30 + SBX_IDLE_CEILING_S))
    # Left unset or empty, the wait is raised to outlast the lease rather than refused: lease is allowed by
    # default (#844), so an upgrade that kept a longer token lifetime or ceiling must not stop here.
    if [[ -z "$wait_given" ]] && ((JANITOR_AGE_S <= lease_live_s)); then
      SBX_JANITOR_WAIT_MINUTES=$((lease_live_s / 60 + 1))
      JANITOR_AGE_S=$((SBX_JANITOR_WAIT_MINUTES * 60))
      log "SBX_JANITOR_WAIT_MINUTES unset or empty: $SBX_JANITOR_WAIT_MINUTES min, to outlast a lease (token lifetime + 30 s + SBX_IDLE_CEILING_S = $lease_live_s s); re-run install-host.sh --janitor on every host with the new bundle"
    fi
    ((JANITOR_AGE_S > lease_live_s)) ||
      die "SBX_JANITOR_WAIT_MINUTES ($JANITOR_AGE_S s) must exceed the token lifetime plus the 30 s leeway plus SBX_IDLE_CEILING_S ($lease_live_s s) when a lease mode is allowed: the janitor would free a workspace under a lease that is still live; raise it to at least $((lease_live_s / 60 + 1)) minutes"
  fi
  local v
  for v in SBX_MAX_PER_SUBJECT SBX_MAX_TOTAL SBX_WORKSPACE_IMAGE_MB; do
    [[ "${!v:-}" =~ $COUNT6_RE ]] || die "$v must be a positive whole number of at most six digits"
  done
  [[ -z "${SBX_MAX_CONCURRENT_CREATES:-}" || "$SBX_MAX_CONCURRENT_CREATES" =~ $COUNT6_RE ]] ||
    die 'SBX_MAX_CONCURRENT_CREATES must be a positive whole number of at most six digits'
  ((SBX_WORKSPACE_IMAGE_MB <= SNAPSHOT_WORKSPACE_MAX_MB)) ||
    die "SBX_WORKSPACE_IMAGE_MB ($SBX_WORKSPACE_IMAGE_MB) is larger than the largest workspace drive a snapshot can have ($SNAPSHOT_WORKSPACE_MAX_MB MiB, deploy/microvm/build-snapshot.sh --workspace-mb) (#907)"
  [[ "${SBX_WORKSPACE_FS_GIB:-}" =~ $COUNT9_RE ]] ||
    die 'SBX_WORKSPACE_FS_GIB must be a positive whole number of at most nine digits'
  # Workspace disk is not admission-controlled on the worker (SBX0 §5.3): the total quota is the
  # disk control, so every live sandbox's image must fit in 80 % of the workspace filesystem. A
  # coarse, deployment-wide check: each worker's image is its snapshot's drive, which setup.sh cannot
  # see, so it assumes SBX_WORKSPACE_IMAGE_MB per sandbox. With templates built at other sizes, set it
  # to the largest; per-template disk becomes a placement input in a follow-up.
  ((SBX_MAX_TOTAL * SBX_WORKSPACE_IMAGE_MB * 10 <= SBX_WORKSPACE_FS_GIB * 1024 * 8)) ||
    die "SBX_MAX_TOTAL ($SBX_MAX_TOTAL) x SBX_WORKSPACE_IMAGE_MB ($SBX_WORKSPACE_IMAGE_MB) exceeds 80% of SBX_WORKSPACE_FS_GIB ($SBX_WORKSPACE_FS_GIB GiB)"
  # SBX0 §5.4: the worker's idle reclaim outlasts the sandbox, so it never reclaims a live one.
  # off: no SH_SANDBOX_MAX_LIFETIME_SECONDS (MAX_LIFETIME_S empty), so the control plane keeps the
  # absolute lifetime, and the idle follows SBX_LIFETIME_DAYS, as before idle lifetimes.
  LIFETIME_S=$((SBX_LIFETIME_DAYS * 86400))
  MAX_LIFETIME_S=''
  local longest_days="$SBX_LIFETIME_DAYS"
  if [[ "$SBX_MAX_LIFETIME_DAYS" != off ]]; then
    MAX_LIFETIME_S=$((SBX_MAX_LIFETIME_DAYS * 86400))
    longest_days="$SBX_MAX_LIFETIME_DAYS"
  fi
  WORKSPACE_IDLE_H=$((longest_days * 24 + 48))
  ((WORKSPACE_IDLE_H * 3600 > longest_days * 86400)) || die 'SH_WORKSPACE_IDLE must exceed the longest sandbox lifetime'
  # check_host_idle, check_host_ceiling and check_host_value run in preflight, once the live maximum is read.

  validate_templates
  validate_profile
  validate_store
  # After the store (the profile may turn it on): a retired entry needs it.
  [[ -z "$RETIRED_TEMPLATES" || -n "$STORE_ON" ]] ||
    die "template '${RETIRED_TEMPLATES%% *}' is retired, which needs the template store (SBX_TEMPLATE_STORE=1): without it SBX_TEMPLATES_FILE is the catalog, and a retired entry would be served"
  # After the store: a template host may list no worker in SBX_EGRESS_HOSTS.
  validate_egress
  validate_release
  # After the profile and the store: the policy lives in the template store.
  validate_policy

  local pair
  for pair in ATTACH EXEC API MOCA; do
    local cert="SBX_${pair}_TLS_CERT" key="SBX_${pair}_TLS_KEY"
    [[ -z "${!cert:-}" && -z "${!key:-}" ]] || [[ -f "${!cert:-/nonexistent}" && -f "${!key:-/nonexistent}" ]] ||
      die "$cert and $key must both name readable files, or both be unset"
  done
  NS="$SBX_NAMESPACE"
}

# SBX_PROFILE (combined control plane design §3.6). Sets COMBINED, the overlay and the API Route's
# name, and turns the template store on (the combined overlay mounts its Secret unconditionally).
COMBINED=''
validate_profile() {
  case "${SBX_PROFILE:-sandbox}" in
  sandbox) return 0 ;;
  combined) ;;
  *) die 'SBX_PROFILE must be sandbox or combined' ;;
  esac
  COMBINED=1
  # This installer keeps test users off the combined profile (its moca-settings carries a
  # hardcoded SH_TEST_USERS=0): refuse the knobs rather than ignore them, the same reasoning as
  # the oidc-only knobs above -- a silently ignored SBX_TEST_USERS would look like a deployment
  # that has them.
  # SBX_TEST_USERS_ENROLLED needs no refusal of its own here: a flag without a count is refused in
  # validate() and a count needs the flag there, so only the count line can fire.
  [[ "$TEST_USERS" == 0 ]] ||
    die 'SBX_TEST_USERS is not supported with SBX_PROFILE=combined (this installer keeps test users off there); unset it'
  OVERLAY_REL=../../k8s/overlays/ocp-combined
  API_ROUTE='moca-api'
  [[ "${SBX_MOCA_HOST:-}" =~ $HOST_RE ]] || die 'SBX_MOCA_HOST is required with SBX_PROFILE=combined (the supervisor Route host)'
  local h
  for h in "$SBX_ATTACH_HOST" "$SBX_EXEC_HOST" "$SBX_API_HOST"; do
    [[ "$SBX_MOCA_HOST" != "$h" ]] || die 'SBX_MOCA_HOST must differ from the attach, exec and API hosts'
  done
  # The switch itself: validate_egress runs after this (and after validate_store, for SBX_EGRESS_HOSTS).
  [[ "${SBX_EGRESS_CREDENTIALS:-}" != 1 ]] ||
    die 'SBX_EGRESS_CREDENTIALS=1 is not supported with SBX_PROFILE=combined yet: both would mount SH_CREDENTIAL_KEK'
  # Pinned by digest, as every image in the namespace: a tag can move under a run.
  [[ "${SBX_SANDBOX_IMAGE:-}" =~ ^[^[:space:]@]+@sha256:[0-9a-f]{64}$ ]] ||
    die 'SBX_SANDBOX_IMAGE is required with SBX_PROFILE=combined, pinned by digest: repository[:tag]@sha256:<64 hex>'
  [[ "$SBX_IMAGE" =~ ^[^[:space:]@]+@sha256:[0-9a-f]{64}$ ]] ||
    die 'SBX_IMAGE must be pinned by digest with SBX_PROFILE=combined: repository[:tag]@sha256:<64 hex>'
  : "${SBX_SANDBOX_REPLICAS:=0}"
  [[ "$SBX_SANDBOX_REPLICAS" =~ ^[0-9]$ ]] || die 'SBX_SANDBOX_REPLICAS must be 0-9'
  [[ "${SBX_TEMPLATE_STORE:-1}" == 1 ]] || die 'SBX_PROFILE=combined needs the template store (SBX_TEMPLATE_STORE=1)'
  SBX_TEMPLATE_STORE=1
}

# SBX_TEMPLATE_STORE and SBX_TEMPLATE_HOSTS (template lifecycle spec §3.1, §6.1, §7.2). Sets STORE_ON,
# STORE_HOSTS (host ids, in order) and STORE_HOSTS_JSON. And SBX_TEMPLATE_AUTO_INSTALL with
# SBX_WORKER_TOKEN_TTL_S (template auto-install design §8.1): sets AUTO_INSTALL.
STORE_ON=''
AUTO_INSTALL=''
STORE_HOSTS=''
STORE_HOSTS_JSON='[]'
validate_store() {
  # Template auto-install (its design §8.1): opt-in, on a store with at least one template host (the
  # agents that install). Checked after the store below; the value first, so a typo is named.
  case "${SBX_TEMPLATE_AUTO_INSTALL:-}" in
    '' | 0) ;;
    1) AUTO_INSTALL=1 ;;
    *) die 'SBX_TEMPLATE_AUTO_INSTALL must be unset, 0 or 1' ;;
  esac
  # The control plane's own bounds (host-config.ts): an hour to 30 days, no leading zero. Refused
  # rather than ignored with auto-install off, where nothing would read it.
  if [[ -n "${SBX_WORKER_TOKEN_TTL_S:-}" ]]; then
    [[ -n "$AUTO_INSTALL" ]] || die 'SBX_WORKER_TOKEN_TTL_S needs SBX_TEMPLATE_AUTO_INSTALL=1'
    [[ "$SBX_WORKER_TOKEN_TTL_S" =~ ^[1-9][0-9]{3,6}$ ]] &&
      ((SBX_WORKER_TOKEN_TTL_S >= 3600 && SBX_WORKER_TOKEN_TTL_S <= 2592000)) ||
      die 'SBX_WORKER_TOKEN_TTL_S must be a whole number of seconds, 3600-2592000'
  fi
  if [[ -n "${SBX_HOST_ACTIVE_LIMIT:-}" ]]; then
    [[ "$SBX_HOST_ACTIVE_LIMIT" =~ ^[1-9][0-9]{0,3}$ ]] ||
      die 'SBX_HOST_ACTIVE_LIMIT must be a whole number of workers, 1-9999, without a leading zero'
  fi
  case "${SBX_BUILD_VM_MEMORY_BOUND:-}" in
    '' | required | auto | off) ;;
    *) die 'SBX_BUILD_VM_MEMORY_BOUND must be unset, required, auto or off' ;;
  esac
  case "${SBX_TEMPLATE_STORE:-}" in
    '' | 0)
      [[ -z "$AUTO_INSTALL" ]] || die 'SBX_TEMPLATE_AUTO_INSTALL=1 needs SBX_TEMPLATE_STORE=1 and SBX_TEMPLATE_HOSTS'
      [[ -z "${SBX_HOST_ACTIVE_LIMIT:-}" ]] || die 'SBX_HOST_ACTIVE_LIMIT needs SBX_TEMPLATE_STORE=1'
      [[ -z "${SBX_BUILD_VM_MEMORY_BOUND:-}" ]] || die 'SBX_BUILD_VM_MEMORY_BOUND needs SBX_TEMPLATE_STORE=1'
      [[ -z "${SBX_TEMPLATE_HOSTS:-}" ]] || die 'SBX_TEMPLATE_HOSTS needs SBX_TEMPLATE_STORE=1'
      [[ -z "${SBX_TEMPLATE_STORAGE_CLASS:-}" ]] || die 'SBX_TEMPLATE_STORAGE_CLASS needs SBX_TEMPLATE_STORE=1'
      return 0
      ;;
    1) STORE_ON=1 ;;
    *) die 'SBX_TEMPLATE_STORE must be unset, 0 or 1' ;;
  esac
  local id seen=' '
  for id in ${SBX_TEMPLATE_HOSTS:-}; do
    [[ "$id" =~ $EGRESS_HOST_RE ]] || die "template host id '$id' must match $EGRESS_HOST_RE"
    [[ "$seen" != *" $id "* ]] || die "template host id '$id' is listed twice in SBX_TEMPLATE_HOSTS"
    seen+="$id "
    STORE_HOSTS+="${STORE_HOSTS:+ }$id"
  done
  [[ -z "$AUTO_INSTALL" || -n "$STORE_HOSTS" ]] || die 'SBX_TEMPLATE_AUTO_INSTALL=1 needs SBX_TEMPLATE_STORE=1 and SBX_TEMPLATE_HOSTS'
  # shellcheck disable=SC2086 # one argument per host; ids hold no whitespace
  STORE_HOSTS_JSON="$(jq -nc '[$ARGS.positional[] | {id: .}]' --args $STORE_HOSTS)"
}

# SBX_TEMPLATE_POLICY_FILE and SBX_ACK_POLICY (#1133). Sets POLICY_ON and POLICY_BODY (the policy as
# compact JSON, its keys in the file's order: the control plane stores it as sent). The file is
# either the bare policy or `mocactl sbx policy --json` output, whose "policy" is taken, as
# `mocactl sbx policy apply --file` takes it. Only the shape is checked here, before anything is
# applied: one JSON object with a schema string and a profiles object. The policy itself (every
# profile, bound and registry) is the control plane's to check, at the write.
POLICY_ON=''
POLICY_BODY=''
validate_policy() {
  case "${SBX_ACK_POLICY:-}" in
    '' | 1) ;;
    *) die 'SBX_ACK_POLICY must be unset or 1' ;;
  esac
  if [[ -z "${SBX_TEMPLATE_POLICY_FILE:-}" ]]; then
    [[ -z "${SBX_ACK_POLICY:-}" ]] || die 'SBX_ACK_POLICY needs SBX_TEMPLATE_POLICY_FILE'
    return 0
  fi
  [[ -n "$STORE_ON" ]] ||
    die 'SBX_TEMPLATE_POLICY_FILE needs the template store, where the policy lives: SBX_TEMPLATE_STORE=1 (or SBX_PROFILE=combined)'
  [[ -f "$SBX_TEMPLATE_POLICY_FILE" && -r "$SBX_TEMPLATE_POLICY_FILE" ]] ||
    die "SBX_TEMPLATE_POLICY_FILE must name a readable file, got '$SBX_TEMPLATE_POLICY_FILE'"
  # -s: exactly one JSON value, so a file holding two (or none) is refused rather than half-read.
  POLICY_BODY="$(jq -cs 'if length == 1 then .[0] else error("not one JSON value") end |
      if type == "object" and has("policy") and (.policy | type) == "object" then .policy else . end' \
    "$SBX_TEMPLATE_POLICY_FILE" 2>/dev/null)" ||
    die "SBX_TEMPLATE_POLICY_FILE ($SBX_TEMPLATE_POLICY_FILE) is not one JSON value"
  jq -e 'type == "object" and (.schema | type) == "string" and (.profiles | type) == "object"' \
    <<<"$POLICY_BODY" >/dev/null ||
    die "SBX_TEMPLATE_POLICY_FILE ($SBX_TEMPLATE_POLICY_FILE) is not a policy: give it as \`mocactl sbx policy --json\` prints it, or its \"policy\" alone"
  POLICY_ON=1
}

# SBX_RELEASE_CONTROL (#338): on unless 0 (#879). Sets RELEASE_ON.
RELEASE_ON=''
validate_release() {
  case "${SBX_RELEASE_CONTROL:-}" in
    0) ;;
    '' | 1) RELEASE_ON=1 ;;
    *) die 'SBX_RELEASE_CONTROL must be unset, 0 or 1' ;;
  esac
}

# SBX_EGRESS_CREDENTIALS and what it takes (spec §4.3). Sets EGRESS_ON, EGRESS_IDS (host ids, in
# order), EGRESS_SPEC ("id=w1,w2" per host) and EGRESS_HOSTS_JSON, and checks the hosts against
# the template workers: each owned by exactly one host, so a bad list is refused before anything is applied.
# Also sets EGRESS_STORE (file|vault, moca#823): which of the two credential-store Components the
# generated kustomization lists.
EGRESS_ON=''
EGRESS_IDS=''
EGRESS_SPEC=''
EGRESS_HOSTS_JSON=''
EGRESS_STORE=''
EGRESS_HOST_RE='^[a-z0-9][a-z0-9-]{0,30}$'
validate_egress() {
  local v
  case "${SBX_EGRESS_CREDENTIALS:-}" in
    '' | 0)
      # The store settings only mean anything with the feature on. Refused rather than ignored: a
      # SBX_VAULT_ADDR that silently did nothing would look like a deployment on Vault that is not.
      for v in SBX_CREDENTIAL_STORE SBX_VAULT_ADDR SBX_VAULT_KV_MOUNT SBX_VAULT_PATH SBX_VAULT_NAMESPACE; do
        [[ -z "${!v:-}" ]] || die "$v needs SBX_EGRESS_CREDENTIALS=1"
      done
      return 0
      ;;
    1) EGRESS_ON=1 ;;
    *) die 'SBX_EGRESS_CREDENTIALS must be unset, 0 or 1' ;;
  esac
  if [[ -n "${SBX_EGRESS_CREDENTIAL_TTL_SECONDS:-}" ]]; then
    [[ "$SBX_EGRESS_CREDENTIAL_TTL_SECONDS" =~ ^([5-9]|[1-9][0-9]|[12][0-9][0-9]|300)$ ]] ||
      die 'SBX_EGRESS_CREDENTIAL_TTL_SECONDS must be a whole number of seconds, 5-300'
  fi
  # file or vault. An unknown value dies here rather than rendering a stack with no store, the same
  # reasoning as the control plane failing STARTUP on a bad SH_CREDENTIAL_STORE (main.ts).
  case "${SBX_CREDENTIAL_STORE:-file}" in
    file) EGRESS_STORE='file' ;;
    vault) EGRESS_STORE='vault' ;;
    *) die 'SBX_CREDENTIAL_STORE must be file or vault' ;;
  esac
  if [[ "$EGRESS_STORE" == vault ]]; then
    [[ -n "${SBX_VAULT_ADDR:-}" ]] || die 'SBX_CREDENTIAL_STORE=vault needs SBX_VAULT_ADDR'
    # The store itself refuses a non-absolute URL at startup; refusing here names the setup variable
    # instead of leaving it to a CrashLoopBackOff.
    [[ "$SBX_VAULT_ADDR" =~ ^https?://[^[:space:]]+$ ]] ||
      die 'SBX_VAULT_ADDR must be an absolute http(s) URL (e.g. https://vault.internal:8200)'
  else
    for v in SBX_VAULT_ADDR SBX_VAULT_KV_MOUNT SBX_VAULT_PATH SBX_VAULT_NAMESPACE; do
      [[ -z "${!v:-}" ]] || die "$v needs SBX_CREDENTIAL_STORE=vault"
    done
  fi
  local spec="${SBX_EGRESS_HOSTS:-}" entry id ws w owned=' ' seen=' '
  if [[ -z "$spec" ]]; then
    # Only template workers: the control plane refuses an egress worker that serves no template.
    spec="kvm=$(printf '%s,' $TEMPLATE_WORKERS)"
    spec="${spec%,}"
  fi
  [[ "$spec" != *[[:space:]]* ]] || die 'SBX_EGRESS_HOSTS must not contain whitespace (kvm-a=w1,w2;kvm-b=w3)'
  local -a entries
  IFS=';' read -r -a entries <<<"$spec"
  for entry in "${entries[@]}"; do
    [[ -n "$entry" ]] || die 'SBX_EGRESS_HOSTS has an empty entry (kvm-a=w1,w2;kvm-b=w3)'
    [[ "$entry" == *=* ]] || die "SBX_EGRESS_HOSTS entry '$entry' is not id=worker,worker"
    id="${entry%%=*}" ws="${entry#*=}"
    [[ "$id" =~ $EGRESS_HOST_RE ]] || die "host id '$id' must match $EGRESS_HOST_RE"
    [[ "$seen" != *" $id "* ]] || die "host id '$id' is listed twice in SBX_EGRESS_HOSTS"
    seen+="$id "
    # A template host may list none (design §4.4, #1130): its agent installs the workers it serves,
    # and egress-config.ts accepts an empty list for an id in SH_TEMPLATE_HOSTS alone.
    [[ -n "$ws" || " $STORE_HOSTS " == *" $id "* ]] || die "SBX_EGRESS_HOSTS entry '$entry' lists no worker"
    local -a wl=()
    [[ -z "$ws" ]] || IFS=',' read -r -a wl <<<"$ws"
    for w in ${wl[@]+"${wl[@]}"}; do
      [[ -n "$w" ]] || die "SBX_EGRESS_HOSTS entry '$entry' has an empty worker"
      [[ " $RETIRED_WORKERS " != *" $w "* ]] ||
        die "worker '$w' is retired (template $(jq -r --arg w "$w" '.[] | select(.worker == $w) | .id' <<<"$TEMPLATES_JSON")): drop it from SBX_EGRESS_HOSTS"
      [[ " $SBX_WORKERS " == *" $w "* ]] || die "worker '$w' is not in SBX_WORKERS (SBX_EGRESS_HOSTS entry '$id')"
      [[ " $TEMPLATE_WORKERS " == *" $w "* ]] || die "worker '$w' serves no template in SBX_TEMPLATES_FILE (SBX_EGRESS_HOSTS entry '$id'): the control plane refuses an egress worker that is not a template worker"
      [[ "$owned" != *" $w "* ]] || die "worker '$w' is listed twice in SBX_EGRESS_HOSTS (one host owns each worker)"
      owned+="$w "
    done
    EGRESS_IDS+="${EGRESS_IDS:+ }$id"
    EGRESS_SPEC+="${EGRESS_SPEC:+ }$id=$ws"
  done
  for w in $TEMPLATE_WORKERS; do
    [[ "$owned" == *" $w "* ]] || die "worker '$w' is not owned by any host in SBX_EGRESS_HOSTS"
  done
  # shellcheck disable=SC2086 # one argument per host; entries hold no whitespace
  EGRESS_HOSTS_JSON="$(jq -nc '[$ARGS.positional[] | split("=") | {id: .[0], workers: (.[1] | if . == "" then [] else split(",") end)}]' --args $EGRESS_SPEC)"
}

# The Secret key that carries a host's bearer: packages/control-plane/src/egress-config.ts
# egressTokenEnvName (kvm-a -> SH_EGRESS_TOKEN_KVM_A), which the control plane reads from
# $CREDENTIALS_DIRECTORY/<NAME>. tests/setup.test.sh pins one hyphenated id.
egress_key() { printf 'SH_EGRESS_TOKEN_%s' "$(printf '%s' "$1" | tr 'a-z-' 'A-Z_')"; }

# The Secret key of a template host's bearer: packages/control-plane/src/host-config.ts
# hostTokenEnvName (kvm-a -> SH_HOST_TOKEN_KVM_A), read from $CREDENTIALS_DIRECTORY/<NAME>.
host_key() { printf 'SH_HOST_TOKEN_%s' "$(printf '%s' "$1" | tr 'a-z-' 'A-Z_')"; }

# The control plane rolls with a new maximum lifetime at once, but a running worker keeps the
# SH_WORKSPACE_IDLE it was installed with until install-host.sh is re-run on its host. Raising the
# maximum past that idle would let a worker reclaim a live sandbox's workspace (SBX0 §5.4), so a
# change against the bundles last written (the proxy for what the hosts run) is refused, before
# anything is applied, unless the operator acknowledges it with SBX_ACK_HOSTS=1.
# A lowered maximum never lowers the idle by itself: the control plane never shortens a deadline, so
# sandboxes keep those set under the old maximum until they pass, and a shorter idle would reclaim
# their workspaces. The bundles keep the highest idle they hold, and at least the live maximum's (the
# one sbx-settings holds before this run) plus two days, until SBX_LOWER_WORKSPACE_IDLE=1, which the
# operator sets once the old maximum has passed since the run that lowered it, or turned it off (a
# host change, so acknowledged as any other). Runs in preflight, after read_live_max.
bundle_idle() { (grep -E '^SH_WORKSPACE_IDLE=' "$1" || true) | tail -1 | cut -d= -f2-; }
check_host_idle() {
  local env id old changed='' olds='' high=0 h bundled=0
  for env in "$GEN"/workers/*/worker.env; do
    [[ -f "$env" ]] || continue
    id="$(basename "$(dirname "$env")")"
    [[ " $SBX_WORKERS " == *" $id "* ]] || continue
    old="$(bundle_idle "$env")"
    [[ "$old" =~ ^[1-9][0-9]{0,5}h$ ]] || continue
    h=$((10#${old%h}))
    ((h <= high)) || high=$h
  done
  bundled=$high
  # The live maximum (read_live_max) floors it too: with deploy/sbx/.generated lost there are no
  # bundles to read, and sandboxes may hold deadlines up to it. The higher of the two wins.
  if [[ -n "$LIVE_MAX_S" ]]; then
    h=$(((LIVE_MAX_S + 3599) / 3600 + 48))
    ((h <= high)) || high=$h
  fi
  if ((high > WORKSPACE_IDLE_H)); then
    # The old maximum, in days, rounded up: the idle is that plus two days.
    local old_days=$(((high - 48 + 23) / 24))
    # off lowers nothing numeric: the deadlines to wait out were set under the maximum it turned off.
    [[ -n "$MAX_LIFETIME_S" ]] || IDLE_LOWERED_BY='the run that turned idle lifetimes off'
    if [[ "${SBX_LOWER_WORKSPACE_IDLE:-}" == 1 ]]; then
      IDLE_LOWERED_FROM_DAYS=$old_days
    elif ((bundled < high)); then
      # The floor comes from the live sbx-settings, not from the bundles (which hold less, or are
      # gone): nothing in them drops; raising them to it is a host change the check below names.
      log "SH_WORKSPACE_IDLE is set to ${high}h, not ${WORKSPACE_IDLE_H}h: the live sbx-settings allows deadlines up to ${old_days} days, which sandboxes may still hold; set SBX_LOWER_WORKSPACE_IDLE=1 for one run only once ${old_days} days have passed since ${IDLE_LOWERED_BY}"
      WORKSPACE_IDLE_H=$high
      IDLE_KEPT=1
    elif [[ -z "$MAX_LIFETIME_S" ]]; then
      log "SH_WORKSPACE_IDLE stays at ${high}h: idle lifetimes are off now, but sandboxes may still hold deadlines set under the previous maximum (${old_days} days); set SBX_LOWER_WORKSPACE_IDLE=1 for one run only once ${old_days} days have passed since ${IDLE_LOWERED_BY}"
      WORKSPACE_IDLE_H=$high
      IDLE_KEPT=1
    else
      log "SH_WORKSPACE_IDLE would drop from ${high}h to ${WORKSPACE_IDLE_H}h with the lower maximum: kept at ${high}h until SBX_LOWER_WORKSPACE_IDLE=1 is set, which is safe only once the old maximum (${old_days} days) has passed since ${IDLE_LOWERED_BY} (sandboxes keep the deadlines set under it)"
      WORKSPACE_IDLE_H=$high
      IDLE_KEPT=1
    fi
  fi
  for env in "$GEN"/workers/*/worker.env; do
    [[ -f "$env" ]] || continue
    id="$(basename "$(dirname "$env")")"
    [[ " $SBX_WORKERS " == *" $id "* ]] || continue # dropped: its token is revoked, it cannot attach
    old="$(bundle_idle "$env")"
    [[ "$old" != "${WORKSPACE_IDLE_H}h" ]] || continue
    changed+=" $id"
    [[ " $olds " == *" ${old:-unset} "* ]] || olds+=" ${old:-unset}"
  done
  [[ -n "$changed" ]] || return 0
  HOSTS_TO_REINSTALL="${changed# }"
  REINSTALL_SETTINGS=SH_WORKSPACE_IDLE
  if [[ -n "$IDLE_LOWERED_FROM_DAYS" ]]; then
    local when="the hosts take the shorter idle when deploy/sbx/install-host.sh is next run on them, which must be after the old maximum (${IDLE_LOWERED_FROM_DAYS} days) has passed since ${IDLE_LOWERED_BY}: sandboxes keep the deadlines set under it"
    [[ "${SBX_ACK_HOSTS:-}" == 1 ]] ||
      die "SH_WORKSPACE_IDLE is lowered from${olds} to ${WORKSPACE_IDLE_H}h for worker(s) ${HOSTS_TO_REINSTALL} (SBX_LOWER_WORKSPACE_IDLE=1), and ${when}. Set SBX_ACK_HOSTS=1 to write the shorter idle into the bundles"
    log "WARNING: SH_WORKSPACE_IDLE is lowered from${olds} to ${WORKSPACE_IDLE_H}h (SBX_LOWER_WORKSPACE_IDLE=1, SBX_ACK_HOSTS=1) for worker(s) ${HOSTS_TO_REINSTALL}: ${when}"
    return 0
  fi
  local cause="SBX_MAX_LIFETIME_DAYS changed, or this deployment's idle now follows it"
  [[ " $olds " != *" unset "* ]] || cause='a bundle from before increment 1b carries none'
  if [[ "${SBX_ACK_HOSTS:-}" != 1 ]]; then
    die "SH_WORKSPACE_IDLE changes from${olds} to ${WORKSPACE_IDLE_H}h for worker(s) ${HOSTS_TO_REINSTALL} (${cause}), and a running worker keeps its old value until deploy/sbx/install-host.sh is re-run on its host. Set SBX_ACK_HOSTS=1 to apply now and re-run install-host.sh with the new bundles on every host right after"
  fi
  log "WARNING: SH_WORKSPACE_IDLE changes from${olds} to ${WORKSPACE_IDLE_H}h (SBX_ACK_HOSTS=1): re-run deploy/sbx/install-host.sh with the new bundle on the host of each of: ${HOSTS_TO_REINSTALL}"
}

# A running worker also keeps the SH_LEASE_IDLE_CEILING_S it was installed with. Unlike the idle, a
# stale ceiling cannot free a live workspace: the worker only clamps an owner's lease idle timeout to
# its old ceiling. So a change is a warning, not a refusal, and its hosts join HOSTS_TO_REINSTALL. A
# bundle from before the ceiling carries none, and install-host.sh gives such a worker 1800 s.
check_host_ceiling() {
  local env id old changed='' olds=''
  for env in "$GEN"/workers/*/worker.env; do
    [[ -f "$env" ]] || continue
    id="$(basename "$(dirname "$env")")"
    [[ " $SBX_WORKERS " == *" $id "* ]] || continue
    old="$( (grep -E '^SH_LEASE_IDLE_CEILING_S=' "$env" || true) | tail -1 | cut -d= -f2-)"
    old="${old:-1800}"
    [[ "$old" != "$SBX_IDLE_CEILING_S" ]] || continue
    changed+=" $id"
    [[ " $olds " == *" $old "* ]] || olds+=" $old"
    [[ " $HOSTS_TO_REINSTALL " == *" $id "* ]] || HOSTS_TO_REINSTALL+="${HOSTS_TO_REINSTALL:+ }$id"
  done
  [[ -n "$changed" ]] || return 0
  REINSTALL_SETTINGS+="${REINSTALL_SETTINGS:+ and }SH_LEASE_IDLE_CEILING_S"
  log "WARNING: SH_LEASE_IDLE_CEILING_S changes from${olds} to ${SBX_IDLE_CEILING_S} for worker(s)${changed}, and a running worker keeps its old ceiling until deploy/sbx/install-host.sh is re-run on its host with the new bundle"
}

# And the SH_LEASE_CACHE_DROP_S and SH_LEASE_CACHE_DROP_CEILING_S it was installed with: a stale value
# only changes when an idle lease's guest drops its page cache, so a change is a warning, as for the
# ceiling. A bundle from before a setting carries none, and install-host.sh gives such a worker the
# worker's default, `dflt`. check_host_value KEY NEW DEFAULT.
check_host_value() {
  local key="$1" new="$2" dflt="$3" env id old changed='' olds=''
  for env in "$GEN"/workers/*/worker.env; do
    [[ -f "$env" ]] || continue
    id="$(basename "$(dirname "$env")")"
    [[ " $SBX_WORKERS " == *" $id "* ]] || continue
    old="$( (grep -E "^$key=" "$env" || true) | tail -1 | cut -d= -f2-)"
    old="${old:-$dflt}"
    [[ "$old" != "$new" ]] || continue
    changed+=" $id"
    [[ " $olds " == *" $old "* ]] || olds+=" $old"
    [[ " $HOSTS_TO_REINSTALL " == *" $id "* ]] || HOSTS_TO_REINSTALL+="${HOSTS_TO_REINSTALL:+ }$id"
  done
  [[ -n "$changed" ]] || return 0
  REINSTALL_SETTINGS+="${REINSTALL_SETTINGS:+ and }$key"
  log "WARNING: $key changes from${olds} to ${new} for worker(s)${changed}, and a running worker keeps its old value until deploy/sbx/install-host.sh is re-run on its host with the new bundle"
}

# The rules of the control plane's parseTemplates (packages/control-plane/src/sandbox-config.ts),
# checked here so a bad file is refused before anything is applied rather than as a pod that never
# boots; plus SBX0 §8.1's: every template's worker is in SBX_WORKERS, one template per worker. A
# retired entry's worker (plan 5 Task 12) is the reverse: out of SBX_WORKERS, so ensure_worker_tokens
# revokes its attach token as a dropped worker's, and in neither TEMPLATE_WORKERS nor SBX_EGRESS_HOSTS.
# Sets TEMPLATE_WORKERS (the served ones), RETIRED_WORKERS and RETIRED_TEMPLATES.
TEMPLATE_WORKERS=''
RETIRED_WORKERS=''
RETIRED_TEMPLATES=''
validate_templates() {
  [[ -f "${SBX_TEMPLATES_FILE:-/nonexistent}" ]] ||
    die 'SBX_TEMPLATES_FILE is required: a JSON list of {id, worker, description, tools}'
  jq -e --arg wre "$WORKER_RE" 'type == "array" and length > 0 and all(.[];
      type == "object"
      and (.id | type == "string" and test("^[a-z0-9][a-z0-9-]{0,30}$"))
      and (.worker | type == "string" and test($wre) and . != "DIR")
      and (.description | type == "string")
      and (.tools | type == "array" and all(.[]; type == "string") and (unique | length) == length)
      and ((has("retired") | not) or (.retired | type == "boolean")))
    and ([.[].id] | unique | length) == length' "$SBX_TEMPLATES_FILE" >/dev/null 2>&1 ||
    die "$SBX_TEMPLATES_FILE is not a non-empty list of {id, worker, description, tools[, retired]}: ids [a-z0-9-] and unique, tools a list of distinct strings, retired true or false"
  local tw id retired seen=' '
  while read -r id tw retired; do
    [[ "$seen" != *" $tw "* ]] || die "template worker '$tw' serves two templates (one worker per template)"
    seen+="$tw "
    if [[ "$retired" == true ]]; then
      [[ " $SBX_WORKERS " != *" $tw "* ]] ||
        die "template '$id' is retired: its worker '$tw' must leave SBX_WORKERS, so its attach token is revoked (deploy/sbx/template-onboarding/template-register.sh --retire-migrated $tw)"
      RETIRED_WORKERS+="${RETIRED_WORKERS:+ }$tw"
      RETIRED_TEMPLATES+="${RETIRED_TEMPLATES:+ }$id"
      continue
    fi
    [[ " $SBX_WORKERS " == *" $tw "* ]] || die "template worker '$tw' is not in SBX_WORKERS"
    TEMPLATE_WORKERS+="${TEMPLATE_WORKERS:+ }$tw"
  done < <(jq -r '.[] | "\(.id) \(.worker) \(.retired // false)"' "$SBX_TEMPLATES_FILE")
  [[ -n "$TEMPLATE_WORKERS" ]] ||
    die "$SBX_TEMPLATES_FILE serves no template: at least one entry must not be retired"
  TEMPLATES_JSON="$(jq -c . "$SBX_TEMPLATES_FILE")"
}

preflight() {
  local t
  for t in kubectl jq openssl; do command -v "$t" >/dev/null || die "needs $t on PATH"; done
  local probe
  probe="$(mktemp -d)"
  openssl genpkey -algorithm ed25519 -out "$probe/k.pem" >/dev/null 2>&1 ||
    { rm -rf "$probe"; die "this openssl ($(openssl version 2>/dev/null)) cannot make Ed25519 keys: use OpenSSL 1.1.1 or later (macOS: brew install openssl@3)"; }
  rm -rf "$probe"
  # Namespace-scoped read: a shared cluster rarely grants `get namespace`, and this never creates one.
  kc get configmaps -n "$NS" -o name >/dev/null 2>&1 ||
    die "namespace $NS must already exist and be readable (this script creates nothing cluster-scoped)"
  check_redis_image
  check_storage_class
  read_live_max
  warn_auto_install_off
  check_host_idle
  check_host_ceiling
  check_host_value SH_LEASE_CACHE_DROP_S "$SBX_LEASE_CACHE_DROP_S" 30
  check_host_value SH_LEASE_CACHE_DROP_CEILING_S "$SBX_LEASE_CACHE_DROP_CEILING_S" 1800
  check_host_value SH_LEASE_FPR_ORDER "$SBX_LEASE_FPR_ORDER" 4
  check_host_value SH_LEASE_HINTS "$SBX_LEASE_HINTS" off
  check_host_value SH_LEASE_TIMING "${SBX_LEASE_TIMING:-unset}" unset
  check_unknown_bundles
  check_policy_store
}

# With SBX_TEMPLATE_POLICY_FILE: whether the template store is new this run (no moca-sbx-templates
# claim yet). A new store holds the image's default policy, adopted at its first boot, so the file
# replaces it with no SBX_ACK_POLICY (apply_policy). Captured first (errexit): a failing get must
# not read as "new". Sets POLICY_FRESH_STORE.
POLICY_FRESH_STORE=''
check_policy_store() {
  [[ -n "$POLICY_ON" ]] || return 0
  local claim
  claim="$(kc get pvc moca-sbx-templates -n "$NS" --ignore-not-found -o name)"
  [[ -n "$claim" ]] || POLICY_FRESH_STORE=1
}

# The maximum the control plane runs with now (sbx-settings), before this run writes its own: live
# sandboxes may hold deadlines up to it, whatever the bundles in deploy/sbx/.generated say. Sets
# SETTINGS_EXIST (an existing deployment) and LIVE_MAX_S (seconds; empty: idle lifetimes are off),
# and LIVE_WORKER_TOKENS (sbx-settings' SH_WORKER_TOKENS now; see warn_auto_install_off).
SETTINGS_EXIST=''
LIVE_MAX_S=''
LIVE_WORKER_TOKENS=''
read_live_max() {
  local json live
  # Captured first (errexit), as in check_redis_image: a failing get must not read as "fresh".
  json="$(kc get configmap sbx-settings -n "$NS" --ignore-not-found -o json)"
  [[ -n "$json" ]] || return 0
  SETTINGS_EXIST=1
  LIVE_WORKER_TOKENS="$(jq -r '.data.SH_WORKER_TOKENS // empty' <<<"$json")"
  live="$(jq -r '.data.SH_SANDBOX_MAX_LIFETIME_SECONDS // empty' <<<"$json")"
  [[ -n "$live" ]] || return 0
  [[ "$live" =~ ^[1-9][0-9]{0,8}$ ]] ||
    die "sbx-settings holds SH_SANDBOX_MAX_LIFETIME_SECONDS=$live, not a whole number of seconds: fix or remove it, then re-run"
  LIVE_MAX_S=$((10#$live))
}

# Turning template auto-install off (its design §8.1): with SBX_TEMPLATE_AUTO_INSTALL off, this run
# writes no SH_WORKER_TOKENS, so where the live sbx-settings has it on, the relay stops admitting
# worker tokens and every agent-installed worker is refused when it next connects. Said, not refused:
# the operator decides, and "Turning auto-install off" in docs/operate/sandbox-service/template-hosts.md says how to recover.
warn_auto_install_off() {
  [[ -z "$AUTO_INSTALL" && "$LIVE_WORKER_TOKENS" == 1 ]] || return 0
  log "WARNING: SBX_TEMPLATE_AUTO_INSTALL is off but the live sbx-settings has SH_WORKER_TOKENS=1: agent-installed workers will be refused by the relay after this run. On each template host, uninstall each one (deploy/sbx/install-host.sh --uninstall <worker> --keep-shared) or reinstall it as an operator's worker with a static token (docs/operate/sandbox-service/template-hosts.md, Turning auto-install off)"
}

# check_host_idle compares against the bundles last written; with none (deploy/sbx/.generated lost,
# or a run from another checkout) it has nothing to compare, and the hosts may run any idle (216h,
# from before idle lifetimes). So on an existing deployment (sbx-settings exists), a run that turns
# idle lifetimes on or changes the maximum is refused, before anything is applied, unless
# SBX_ACK_HOSTS=1; a fresh namespace and the maximum sbx-settings already holds pass. A run that
# lowers the maximum or turns it off keeps the live maximum's idle (check_host_idle), so it changes
# no host; off then passes, and a lowered number still needs the ack, as any changed maximum here.
# SBX_LOWER_WORKSPACE_IDLE=1 under a higher live maximum writes the shorter idle: a host change,
# refused unless acknowledged, off included.
check_unknown_bundles() {
  local w
  for w in $SBX_WORKERS; do
    [[ ! -f "$GEN/workers/$w/worker.env" ]] || return 0
  done
  [[ -n "$SETTINGS_EXIST" ]] || return 0
  local gen="deploy/sbx/${GEN##*/}/workers" live="${LIVE_MAX_S:-unset}" writes="${MAX_LIFETIME_S:-none (off)}"
  if [[ -n "$IDLE_LOWERED_FROM_DAYS" ]]; then
    HOSTS_TO_REINSTALL="$SBX_WORKERS"
    REINSTALL_SETTINGS=SH_WORKSPACE_IDLE
    local when="the hosts take the shorter idle when deploy/sbx/install-host.sh is next run on them, which must be after the old maximum (${IDLE_LOWERED_FROM_DAYS} days) has passed since ${IDLE_LOWERED_BY}: sandboxes keep the deadlines set under it"
    [[ "${SBX_ACK_HOSTS:-}" == 1 ]] ||
      die "the bundles the hosts run are unknown (no $gen), and SH_WORKSPACE_IDLE is lowered to ${WORKSPACE_IDLE_H}h under the live maximum (SH_SANDBOX_MAX_LIFETIME_SECONDS=$live, SBX_LOWER_WORKSPACE_IDLE=1) for worker(s) ${HOSTS_TO_REINSTALL}, and ${when}. Set SBX_ACK_HOSTS=1 to write the shorter idle into the bundles"
    log "WARNING: the bundles the hosts run are unknown (no $gen), and SH_WORKSPACE_IDLE is lowered to ${WORKSPACE_IDLE_H}h (SBX_LOWER_WORKSPACE_IDLE=1, SBX_ACK_HOSTS=1) for worker(s) ${HOSTS_TO_REINSTALL}: ${when}"
    return 0
  fi
  [[ -n "$MAX_LIFETIME_S" ]] || return 0
  [[ "$LIVE_MAX_S" != "$MAX_LIFETIME_S" ]] || return 0
  if [[ -n "$IDLE_KEPT" ]]; then
    [[ "${SBX_ACK_HOSTS:-}" == 1 ]] ||
      die "the bundles the hosts run are unknown (no $gen), and sbx-settings holds SH_SANDBOX_MAX_LIFETIME_SECONDS=$live where this run writes $writes: this run's bundles keep SH_WORKSPACE_IDLE at the live maximum's ${WORKSPACE_IDLE_H}h (above), so no host changes for it. Set SBX_ACK_HOSTS=1 to apply"
    log "WARNING: the bundles the hosts run are unknown (no $gen) and SH_SANDBOX_MAX_LIFETIME_SECONDS changes from $live to $writes (SBX_ACK_HOSTS=1): the new bundles keep SH_WORKSPACE_IDLE at ${WORKSPACE_IDLE_H}h until SBX_LOWER_WORKSPACE_IDLE=1, so no host needs reinstalling for this change"
    return 0
  fi
  HOSTS_TO_REINSTALL="$SBX_WORKERS"
  REINSTALL_SETTINGS=SH_WORKSPACE_IDLE
  if [[ "${SBX_ACK_HOSTS:-}" != 1 ]]; then
    die "the bundles the hosts run are unknown (no $gen), and sbx-settings holds SH_SANDBOX_MAX_LIFETIME_SECONDS=$live where this run writes $MAX_LIFETIME_S: turning idle lifetimes on, or changing the maximum, needs every host's workers reinstalled (deploy/sbx/install-host.sh) with this run's bundles (SH_WORKSPACE_IDLE=${WORKSPACE_IDLE_H}h). Set SBX_ACK_HOSTS=1 and reinstall every host with the new bundles, or set SBX_MAX_LIFETIME_DAYS=off to keep idle lifetimes off"
  fi
  log "WARNING: the bundles the hosts run are unknown (no $gen) and SH_SANDBOX_MAX_LIFETIME_SECONDS changes from $live to $MAX_LIFETIME_S (SBX_ACK_HOSTS=1): re-run deploy/sbx/install-host.sh with the new bundle on the host of each of: $HOSTS_TO_REINSTALL"
}

# Without SBX_REDIS_IMAGE the overlay runs the base's Valkey 9, which cannot read RDB format 12 (what
# Redis 7.4 writes): a namespace whose redis StatefulSet runs another image would crash-loop redis-0
# once switched (#811). So that is refused, before anything is applied; a fresh namespace (no
# StatefulSet) and one already on Valkey pass. docs/operate/sandbox-service/runbook.md §2.
check_redis_image() {
  [[ -z "${SBX_REDIS_IMAGE:-}" ]] || return 0
  local json image repo
  # Captured first (errexit), as in route_cert: a failing get must not read as "no StatefulSet".
  json="$(kc get statefulset redis -n "$NS" --ignore-not-found -o json)"
  [[ -n "$json" ]] || return 0
  image="$(jq -r '(.spec.template.spec.containers // []) | (map(select(.name == "redis")) + .)[0].image // empty' <<<"$json")"
  [[ -n "$image" ]] || die "could not read the image of StatefulSet redis in $NS"
  repo="${image%%@*}"
  [[ "${repo##*/}" != *:* ]] || repo="${repo%:*}"
  [[ "$repo" != *valkey/valkey* ]] || return 0
  die "StatefulSet redis in $NS runs $image, not Valkey, and Valkey 9 (the default without SBX_REDIS_IMAGE) cannot read the RDB format 12 Redis 7.4 writes: redis-0 would crash-loop. Until the data is migrated, set SBX_REDIS_IMAGE to that image pinned by digest (repository[:tag]@sha256:<digest>; the running digest: kubectl -n $NS get pod redis-0 -o jsonpath='{.status.containerStatuses[0].imageID}'). See docs/operate/sandbox-service/runbook.md §2"
}

# Every PVC whose class this run writes (write_overlay emits one patch per name here; the template
# store follows its own knob, the rest SBX_STORAGE_CLASS; the conditions mirror write_overlay's, so a
# claim this run does not render is neither patched nor checked -- applying
# it could not change the claim, and kustomize SKIPS a patch whose target nothing matches, silently and
# with exit 0, so the class would simply never be applied rather than failing the build).
rendered_pvc_claims() {
  [[ -z "$STORE_ON" && -z "$COMBINED" ]] || printf 'moca-sbx-templates\n'
  # EGRESS_STORE, not just EGRESS_ON: the vault component renders no credential PVC, so with
  # SBX_CREDENTIAL_STORE=vault this run neither patches nor should check moca-sbx-credentials. A
  # namespace migrating file -> vault still has the old claim live, and checking it would die about a
  # class on a claim this run no longer manages.
  [[ -z "$EGRESS_ON" || "$EGRESS_STORE" == vault ]] || printf 'moca-sbx-credentials\n'
  [[ -n "$COMBINED" ]] && printf 'moca-credentials\n'
  return 0
}

# SBX_STORAGE_CLASS on an existing deployment: Kubernetes forbids changing volumeClaimTemplates on
# a StatefulSet that already exists, so the redis patch would make every later apply Forbidden (the
# run dies under set -e before the rollouts and bundles). A pre-existing template therefore pins
# the knob: set and different, or unset while the knob is set, is refused before anything is
# applied. A fresh namespace (no StatefulSet) and an already-matching class pass. The component
# PVCs fail the same way one object later in the stream: PVC.spec.storageClassName is immutable
# once set (the API allows only nil -> set), so each claim this run renders is preflighted alike
# (check_claim_class) -- a differing class, or a run whose apply would drop a class an earlier run
# applied, is refused before anything is applied.
check_storage_class() {
  local json claim
  # Captured first (errexit), as in check_redis_image: a failing get must not read as "no StatefulSet".
  json="$(kc get statefulset redis -n "$NS" --ignore-not-found -o json)"
  if [[ -n "$json" ]]; then
    check_sts_class "$json"
  fi
  for claim in $(rendered_pvc_claims); do
    check_claim_class "$claim"
  done
  [[ -z "$STORE_ON" && -z "$COMBINED" ]] || warn_immediate_store_class
}

# The store is a second block claim on the control plane, and the two must attach to the same node.
# An Immediate class provisions in a fixed zone: on a multi-zone cluster the store and the
# credential claim can land in different zones and the second never attaches. Only warn when a
# second block claim is actually rendered -- with egress credentials off (or the Vault store) the
# store is the control plane's only block claim, and an Immediate class is harmless there. Best
# effort: the class may be unreadable with this operator's rights, and a single-zone cluster is
# fine with it.
warn_immediate_store_class() {
  local class mode
  [[ -n "$COMBINED" || (-n "$EGRESS_ON" && "$EGRESS_STORE" != vault) ]] || return 0
  class="$(pvc_expected_class moca-sbx-templates)"
  [[ -n "$class" ]] || return 0
  mode="$(kc get storageclass "$class" -o jsonpath='{.volumeBindingMode}' 2>/dev/null || true)"
  [[ "$mode" == Immediate ]] || return 0
  log "WARNING: storage class $class (the template store's) binds immediately; on a cluster with more than one zone the control plane's two block claims (the credential store and the template store) can land in different zones and the second never attaches. Use a WaitForFirstConsumer class for SBX_TEMPLATE_STORAGE_CLASS, or keep the deployment single-zone."
}

# The redis half: $1 is the live StatefulSet's JSON, captured before anything else runs.
check_sts_class() {
  local live
  live="$(jq -r '.spec.volumeClaimTemplates[0].spec.storageClassName // empty' <<<"$1")"
  if [[ -n "${SBX_STORAGE_CLASS:-}" ]]; then
    # Forward: a differing (or unset) live class against a set knob is the apply the API refuses.
    [[ "$live" == "$SBX_STORAGE_CLASS" ]] ||
      die "StatefulSet redis in $NS already exists with volumeClaimTemplates its API refuses to change in place (live class: '${live:-unset}'), so SBX_STORAGE_CLASS=$SBX_STORAGE_CLASS cannot be applied: keep SBX_STORAGE_CLASS=$live for this deployment (its claim keeps the class it was created with), or, to change it, kubectl -n $NS delete sts redis --cascade=orphan (the pod and the data-redis-0 claim survive; a re-run's StatefulSet adopts both, and the claim keeps its class) and re-run"
  else
    # Reverse (review round 2): a live class can only have come from an earlier knob run
    # (base/redis.yaml sets none, and admission does not fill volumeClaimTemplates), and
    # apply_stack applies the overlay, the StatefulSet with it, client-side: its three-way merge
    # DROPS the storageClassName the last applied configuration had and this one lacks, which
    # changes volumeClaimTemplates -- the same Forbidden, partway through the object stream. Refused.
    [[ -z "$live" ]] ||
      die "StatefulSet redis in $NS carries storageClassName '$live' an earlier SBX_STORAGE_CLASS run set, and this run has SBX_STORAGE_CLASS unset: the apply would remove the field (the client-side apply's three-way merge drops what the last applied configuration had and this one lacks), which changes volumeClaimTemplates and is Forbidden. Set SBX_STORAGE_CLASS=$live (the claim keeps that class either way)"
  fi
}

# The class a rendered claim must carry, and the knob that sets it. The template store has its own
# knob (SBX_TEMPLATE_STORAGE_CLASS) so a multi-zone cluster can bind it in the pod's zone without
# moving the claims that already exist onto that class (their classes are immutable); every other
# claim follows SBX_STORAGE_CLASS.
pvc_expected_class() {
  case "$1" in
    moca-sbx-templates) printf '%s' "${SBX_TEMPLATE_STORAGE_CLASS:-${SBX_STORAGE_CLASS:-}}" ;;
    *) printf '%s' "${SBX_STORAGE_CLASS:-}" ;;
  esac
}
pvc_class_knob() {
  case "$1" in
    moca-sbx-templates)
      if [[ -n "${SBX_TEMPLATE_STORAGE_CLASS:-}" ]]; then printf '%s' SBX_TEMPLATE_STORAGE_CLASS
      else printf '%s' SBX_STORAGE_CLASS; fi ;;
    *) printf '%s' SBX_STORAGE_CLASS ;;
  esac
}

# The claim half (review round 3): PVC.spec.storageClassName is immutable once set (the API allows
# only nil -> set), and apply_stack applies the claims in the same client-side apply of the overlay
# as the StatefulSet, so a run whose knob disagrees with a live claim this run renders is the same
# Forbidden one object later in the stream -- redis applies, then the claim fails, partway through.
# A claim with NO class
# passes in both directions: nil -> set is the one transition the API allows, and a knob-unset run
# writes nothing. A knob-unset run is refused only when an earlier run of the claim's knob applied
# the live class, since only then does the apply drop it (#935). The claims come from the overlay,
# which apply_stack applies client-side (`kc apply -k`): its three-way merge removes a field only
# when the last-applied-configuration annotation has it and the new config does not. On a cluster
# with a default StorageClass, the DefaultStorageClass admission plugin fills the class in when the
# claim is created, so it is on the claim but not in last-applied, and a knob-unset apply leaves it
# alone. The StatefulSet half above has no such case: admission does not fill volumeClaimTemplates.
check_claim_class() {
  local json live want knob hint=''
  # Captured first (errexit), as in check_redis_image: a failing get must not read as "no PVC".
  json="$(kc get pvc "$1" -n "$NS" --ignore-not-found -o json)"
  [[ -n "$json" ]] || return 0
  live="$(jq -r '.spec.storageClassName // empty' <<<"$json")"
  [[ -z "$live" ]] && return 0
  want="$(pvc_expected_class "$1")"
  knob="$(pvc_class_knob "$1")"
  # The store has a second knob: when it is the one that must be set, name it too, so an operator
  # whose other claims cannot move is not sent to migrate them.
  [[ "$1" != moca-sbx-templates || "$knob" == SBX_TEMPLATE_STORAGE_CLASS ]] ||
    hint=" (or set SBX_TEMPLATE_STORAGE_CLASS=$live to pin only the store)"
  if [[ -z "$want" ]]; then
    case "$(claim_class_owner "$json")" in
      none)
        log "PVC $1 carries storageClassName '$live' that no $knob run applied (the cluster's default class); kept"
        return 0 ;;
      unknown)
        die "PVC $1 in $NS carries storageClassName '$live', and its kubectl.kubernetes.io/last-applied-configuration annotation is not valid JSON, so this run cannot tell whether an earlier $knob run applied the class (a knob-unset apply would then remove it, which the API refuses on a set class). Set $knob=$live (the claim keeps that class either way)" ;;
    esac
  fi
  if [[ -n "$want" ]]; then
    [[ "$live" == "$want" ]] ||
      die "PVC $1 in $NS already exists with storageClassName '$live', which the API refuses to change in place (PVC.spec.storageClassName is immutable, apart from nil to set), so $knob=$want cannot be applied: keep $knob=$live for this deployment (the claim keeps the class it was created with), or, to change it, kubectl -n $NS delete pvc $1 (its contents do not survive) and re-run$hint"
  else
    die "PVC $1 in $NS carries storageClassName '$live' an earlier $knob run set, and this run has $knob unset: the apply would remove the field (the client-side merge drops what the last applied configuration had and this one lacks), which the API refuses on a set class. Set $knob=$live (the claim keeps that class either way)$hint"
  fi
}

# Who applied spec.storageClassName to the PVC whose JSON is $1, printed as one word: `run` (an
# earlier run applied it), `none` (no run did: a class the cluster defaulted at create), or `unknown`
# (the annotation is there but is not valid JSON, so the run cannot tell; refused, fail-closed). The
# overlay is applied client-side, so what a run applied is its last-applied-configuration
# annotation, which is also what the client-side three-way merge removes fields by; no annotation
# means no run applied anything.
claim_class_owner() {
  jq -r '(.metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"] // "{}")
    | (fromjson? // "\u0000unparsable")
    | if . == "\u0000unparsable" then "unknown"
      elif type == "object" and ((.spec.storageClassName? // "") | tostring | length > 0) then "run"
      else "none" end' <<<"$1"
}

# SBX_PROFILE=combined in an SBX0 namespace would add the harness's keys to its moca-mu1 and switch
# its overlay (combined design §3.6: a namespace of its own). Refused, before anything is applied,
# when moca-mu1 holds SBX0's janitor token but no exchange token, or the sbx-api Route exists, unless
# SBX_CONVERT_TO_COMBINED=1. Only key names are read, never a value.
check_combined_namespace() {
  [[ -n "$COMBINED" ]] || return 0
  if [[ "${SBX_CONVERT_TO_COMBINED:-}" == 1 ]]; then
    log "SBX_CONVERT_TO_COMBINED=1: not checking whether $NS is an SBX0 namespace"
    return 0
  fi
  [[ -z "${SBX_CONVERT_TO_COMBINED:-}" || "$SBX_CONVERT_TO_COMBINED" == 0 ]] ||
    die 'SBX_CONVERT_TO_COMBINED must be unset, 0 or 1'
  local json route why=''
  json="$(secret_json moca-mu1)" || die "could not read the Secret moca-mu1 in $NS"
  if [[ -n "$json" ]] &&
    jq -e '(.data // {}) | has("SH_JANITOR_TOKEN") and (has("SH_EXCHANGE_TOKEN") | not)' <<<"$json" >/dev/null; then
    why='its moca-mu1 holds SH_JANITOR_TOKEN but no SH_EXCHANGE_TOKEN'
  fi
  route="$(kc get route sbx-api -n "$NS" --ignore-not-found -o name)" || die "could not read the Routes in $NS"
  [[ -z "$route" ]] || why="${why:+$why, and }it has the sbx-api Route"
  [[ -z "$why" ]] ||
    die "namespace $NS looks like an SBX0 (sandbox profile) namespace: $why. SBX_PROFILE=combined needs a namespace of its own; set SBX_CONVERT_TO_COMBINED=1 only to convert this one on purpose"
}

secret_json() { kc get secret "$1" -n "$NS" --ignore-not-found -o json; }
json_value() { printf '%s' "$1" | jq -r --arg k "$2" '.data[$k] // empty' | base64 --decode; }
rand_hex() { openssl rand -hex 32; }

# apply_secret NAME KEY...: the values are $S_0, $S_1, ... in the caller's (sub)shell environment;
# jq reads them from its environment, so no value reaches argv. Server-side apply with one field
# manager. Revocation (when a key is no longer listed) is handled by an explicit null patch after,
# never by relying on pruning stringData keys.
apply_secret() {
  local name="$1"
  shift
  jq -n --arg name "$name" --arg ns "$NS" \
    '{apiVersion: "v1", kind: "Secret", type: "Opaque",
      metadata: {name: $name, namespace: $ns, labels: {"sbx.moca.dev/setup": "true"}},
      stringData: ([$ARGS.positional | to_entries[] | {key: .value, value: env["S_\(.key)"]}] | from_entries)}' \
    --args "$@" | kc apply --server-side --force-conflicts --field-manager=sbx-setup -f - >/dev/null
}

ensure_redis_secret() {
  local json pw
  json="$(secret_json moca-redis)"
  pw="$(json_value "$json" REDIS_PASSWORD)"
  [[ -n "$pw" ]] || { log 'generating the Redis password'; pw="$(rand_hex)"; }
  (
    export S_0="$pw" S_1="redis://:$pw@redis.$NS.svc:6379"
    S_2="$(printf 'requirepass %s\nappendonly yes\ndir /data\nmaxmemory 200mb\nmaxmemory-policy noeviction\n' "$pw")"
    export S_2
    apply_secret moca-redis REDIS_PASSWORD REDIS_URL redis.conf
  )
}

# The base relay requires SH_RELAY_TOKEN, the attach fallback for an id with no directory token.
# SBX0 hands it to nobody; it exists so the relay boots, and is random so nobody can use it. From
# 1b there is no harness exec token (spec §3.1): the overlay drops the env entry, and
# remove_exec_token drops a 1a namespace's key once the new relay is up.
ensure_relay_secret() {
  local json relay exec=''
  json="$(secret_json moca-relay)"
  relay="$(json_value "$json" SH_RELAY_TOKEN)"
  [[ -n "$relay" ]] || { log 'generating SH_RELAY_TOKEN'; relay="$(rand_hex)"; }
  if [[ -z "$COMBINED" ]]; then
    (
      export S_0="$relay"
      apply_secret moca-relay SH_RELAY_TOKEN
    )
    return 0
  fi
  # Combined (design §3.6): the harness is an Exec caller too, with its own token, which the
  # supervisor and the relay both read from moca-relay. The in-cluster container sandbox attaches
  # with SH_RELAY_TOKEN, from moca-relay-attach as deploy/k8s/setup.sh lays it out.
  exec="$(json_value "$json" MOCA_RELAY_EXEC_TOKEN)"
  [[ -n "$exec" ]] || { log 'generating MOCA_RELAY_EXEC_TOKEN (the harness Exec caller)'; exec="$(rand_hex)"; }
  [[ "$exec" != "$relay" ]] || die 'moca-relay MOCA_RELAY_EXEC_TOKEN equals SH_RELAY_TOKEN: delete one and re-run'
  (
    export S_0="$relay" S_1="$exec"
    apply_secret moca-relay SH_RELAY_TOKEN MOCA_RELAY_EXEC_TOKEN
    export S_0="$relay"
    apply_secret moca-relay-attach SH_RELAY_TOKEN
  )
}

# A namespace set up by 1a holds MOCA_RELAY_EXEC_TOKEN in moca-relay, removed by explicit null patch
# (server-side apply does not prune it). Only AFTER the new relay has rolled out: the 1a relay's
# template requires that key, so removing it earlier, in a run that then fails, would leave any
# restarted 1a relay pod in CreateContainerConfigError.
remove_exec_token() {
  [[ -z "$COMBINED" ]] || return 0 # the harness's caller token stays (combined design §3.6)
  local json
  # Captured first (errexit), as in route_cert: inside the `if`, a failing get would read as "no key".
  json="$(secret_json moca-relay)"
  if jq -e '.data // {} | has("MOCA_RELAY_EXEC_TOKEN")' <<<"$json" >/dev/null; then
    log "removing MOCA_RELAY_EXEC_TOKEN from moca-relay (SBX0 has no harness caller)"
    kc patch secret moca-relay -n "$NS" --type=merge -p '{"data":{"MOCA_RELAY_EXEC_TOKEN":null}}' >/dev/null
  fi
}

# One attach token per worker id in moca-relay-sandbox-tokens, which the relay reads on each attach
# (P6.2 §2.1). Generated once and kept; an id no longer listed is revoked with an explicit null patch.
ensure_worker_tokens() {
  local json stale patch
  json="$(secret_json moca-relay-sandbox-tokens)"
  (
    i=0
    for w in $SBX_WORKERS; do
      tok="$(json_value "$json" "$w")"
      [[ -n "$tok" ]] || { log "generating the attach token for worker $w"; tok="$(rand_hex)"; }
      export "S_$i=$tok"
      i=$((i + 1))
    done
    # shellcheck disable=SC2086 # one argument per id; ids are validated identifiers
    apply_secret moca-relay-sandbox-tokens $SBX_WORKERS
  )
  # Revoke any worker id no longer in SBX_WORKERS with an explicit null patch (not apply pruning).
  stale="$(printf '%s' "$json" | jq -r '.data // {} | keys[]' | while read -r k; do
    [[ " $SBX_WORKERS " == *" $k "* ]] || printf '%s\n' "$k"
  done)"
  if [[ -n "$stale" ]]; then
    log "revoking the attach token of worker(s) no longer listed: $(printf '%s' "$stale" | tr '\n' ' ')"
    patch="$(printf '%s\n' "$stale" | jq -Rnc '{data: ([inputs | {key: ., value: null}] | from_entries)}')"
    kc patch secret moca-relay-sandbox-tokens -n "$NS" --type=merge -p "$patch" >/dev/null
  fi
}

# Increment 1a's static client tokens (spec §3.1), revoked by deleting their Secrets; their
# bundles go too.
remove_client_tokens() {
  local s
  for s in sbx-relay-clients sbx-relay-client-keys; do
    [[ -z "$(secret_json "$s")" ]] || { log "removing $s (increment 1a's static client tokens)"; kc delete secret "$s" -n "$NS" >/dev/null; }
  done
  [[ ! -d "$GEN/clients" ]] || { log 'deleting the 1a client bundles'; rm -rf "$GEN/clients"; }
}

# The control plane's Ed25519 signing key (moca-mu1: PKCS#8 DER as one line of base64, the form
# token.ts's makeSigner takes) and the public keyset the relay verifies with (sbx-token-keys:
# <kid>:<base64 SPKI>). Generated once and kept. The kid is sha256(SPKI DER)[:16] hex -- token.ts's
# keyIdFor -- so the keyset parses with parseKeyset. The private key lives only in a 0700 temp dir
# and apply_secret's environment.
# moca-mu1 also holds the host janitor's bearer, SH_JANITOR_TOKEN (spec §8.1: generated once and
# kept). Both keys ride in the one apply: with one field manager, an apply that omitted a key would
# prune it.
ensure_signing_key() {
  local json priv dir jtok itok foreign='' published
  json="$(secret_json moca-mu1)"
  # A moca-mu1 this script did not write is a MOCA control plane's key (a shared namespace, or a
  # copied Secret), and signing with it would tie the two stacks together: refused, below, unless
  # its public key is already the one sbx-token-keys publishes (a namespace set up before the label).
  if [[ -n "$json" ]] && ! jq -e '.metadata.labels["sbx.moca.dev/setup"] == "true"' <<<"$json" >/dev/null; then
    foreign=1
    published="$(json_value "$(secret_json sbx-token-keys)" PUBLIC_KEYS)"
  fi
  priv="$(json_value "$json" SH_SESSION_TOKEN_PRIVATE_KEY)"
  jtok="$(json_value "$json" SH_JANITOR_TOKEN)"
  itok="$(json_value "$json" SH_INSTALLER_TOKEN)"
  # Combined: the harness's keys beside SBX0's (combined design §3.5), each generated once and kept.
  local kek='' xtok=''
  if [[ -n "$COMBINED" ]]; then
    kek="$(json_value "$json" SH_CREDENTIAL_KEK)"
    [[ -n "$kek" ]] || { log 'generating the credential KEK (SH_CREDENTIAL_KEK)'; kek="$(openssl rand -base64 32 | tr -d '\n')"; }
    xtok="$(json_value "$json" SH_EXCHANGE_TOKEN)"
    [[ -n "$xtok" ]] || { log 'generating the exchange token (SH_EXCHANGE_TOKEN)'; xtok="$(rand_hex)"; }
  fi
  if [[ -z "$jtok" ]]; then
    log 'generating the janitor token (SH_JANITOR_TOKEN)'
    jtok="$(rand_hex)"
  fi
  if [[ -z "$itok" ]]; then
    log 'generating the installer token (SH_INSTALLER_TOKEN)'
    itok="$(rand_hex)"
  fi
  # The control plane refuses one under 32 characters; it travels in an HTTP header file, so no space.
  [[ "$jtok" =~ ^[[:graph:]]{32,}$ ]] ||
    die 'moca-mu1 SH_JANITOR_TOKEN is not 32+ printable characters: delete the key and re-run (this rotates it)'
  [[ "$itok" =~ ^[[:graph:]]{32,}$ ]] ||
    die 'moca-mu1 SH_INSTALLER_TOKEN is not 32+ printable characters: delete the key and re-run (this rotates it)'
  dir="$(mktemp -d)"
  (
    trap 'rm -rf "$dir"' EXIT
    chmod 700 "$dir"
    if [[ -z "$priv" ]]; then
      log 'generating the sandbox token signing key (Ed25519)'
      openssl genpkey -algorithm ed25519 -out "$dir/k.pem" 2>/dev/null || die 'openssl could not generate an Ed25519 key'
      openssl pkey -in "$dir/k.pem" -outform DER -out "$dir/k.der" 2>/dev/null || die 'openssl could not export the key as PKCS#8 DER'
      priv="$(base64 <"$dir/k.der" | tr -d '\n')"
    else
      printf '%s' "$priv" | base64 --decode >"$dir/k.der"
    fi
    openssl pkey -inform DER -in "$dir/k.der" -pubout -outform DER -out "$dir/pub.der" 2>/dev/null ||
      die 'moca-mu1 SH_SESSION_TOKEN_PRIVATE_KEY is not a PKCS#8 private key: delete the Secret and re-run (this rotates the key)'
    kid="$(openssl dgst -sha256 -hex <"$dir/pub.der" | awk '{print substr($NF, 1, 16)}')"
    spki="$(base64 <"$dir/pub.der" | tr -d '\n')"
    [[ -z "$foreign" || "$published" == "$kid:$spki" ]] ||
      die 'moca-mu1 exists but was not created by deploy/sbx/setup.sh: SBX0 needs a namespace of its own (or delete the Secret, which rotates the key)'
    if [[ -n "$COMBINED" ]]; then
      # SH_SESSION_TOKEN_PUBLIC_KEYS is what the supervisor verifies session tokens with: the same
      # <kid>:<SPKI> as sbx-token-keys (genkeys.ts's format).
      export S_0="$priv" S_1="$jtok" S_2="$kid:$spki" S_3="$kek" S_4="$xtok" S_5="$itok"
      apply_secret moca-mu1 SH_SESSION_TOKEN_PRIVATE_KEY SH_JANITOR_TOKEN SH_SESSION_TOKEN_PUBLIC_KEYS \
        SH_CREDENTIAL_KEK SH_EXCHANGE_TOKEN SH_INSTALLER_TOKEN
    else
      export S_0="$priv" S_1="$jtok" S_2="$itok"
      apply_secret moca-mu1 SH_SESSION_TOKEN_PRIVATE_KEY SH_JANITOR_TOKEN SH_INSTALLER_TOKEN
    fi
    export S_0="$kid:$spki"
    apply_secret sbx-token-keys PUBLIC_KEYS
  )
}

# The egress Secret, sbx-egress (SBX_EGRESS_CREDENTIALS=1 only): SH_CREDENTIAL_KEK (32 random bytes,
# base64: what keksFromBase64 reads) and one bearer per host (rand_hex, 64 hex). Each generated once
# and kept. Separate from moca-mu1, so an off run leaves moca-mu1's apply unchanged and the KEK
# survives turning the feature off. A host no longer listed has its token removed by an explicit null
# patch (not apply pruning): the control plane then refuses it within one credential TTL. Every key
# rides in each apply: with one field manager, an apply that omitted one would prune it.
ensure_egress_secrets() {
  [[ -n "$EGRESS_ON" ]] || return 0
  local json kek id key stale patch k want=' '
  json="$(secret_json sbx-egress)"
  kek="$(json_value "$json" SH_CREDENTIAL_KEK)"
  [[ -n "$kek" ]] || { log 'generating the credential KEK (SH_CREDENTIAL_KEK)'; kek="$(openssl rand -base64 32 | tr -d '\n')"; }
  # keksFromBase64 reads a comma-separated ring, newest first: every entry must be 32 bytes. An
  # existing ring is never rewritten, and a bad one is not met with advice to delete it.
  local entry n=0 bad=''
  local -a ring
  IFS=',' read -r -a ring <<<"$kek"
  for entry in "${ring[@]}"; do
    entry="${entry//[[:space:]]/}"
    [[ -n "$entry" ]] || continue
    n=$((n + 1))
    [[ "$(printf '%s' "$entry" | base64 --decode 2>/dev/null | wc -c | tr -d ' ')" == 32 ]] || bad=1
  done
  if [[ -n "$bad" || "$n" == 0 ]]; then
    if [[ "$kek" == *,* ]]; then
      die 'sbx-egress SH_CREDENTIAL_KEK is a ring with an entry that is not 32 bytes of base64: fix that entry in the Secret by hand (every entry, newest first, must decode to 32 bytes)'
    fi
    die 'sbx-egress SH_CREDENTIAL_KEK is not 32 bytes of base64: delete the key and re-run (this makes stored credentials unreadable)'
  fi
  (
    export S_0="$kek"
    local i=1 tok names=''
    for id in $EGRESS_IDS; do
      key="$(egress_key "$id")"
      tok="$(json_value "$json" "$key")"
      [[ -n "$tok" ]] || { log "generating the egress token of host $id"; tok="$(rand_hex)"; }
      export "S_$i=$tok"
      names+=" $key"
      i=$((i + 1))
    done
    # shellcheck disable=SC2086 # one argument per key; the names are validated identifiers
    apply_secret sbx-egress SH_CREDENTIAL_KEK $names
  )
  for id in $EGRESS_IDS; do want+="$(egress_key "$id") "; done
  stale="$(printf '%s' "$json" | jq -r '.data // {} | keys[]' | while read -r k; do
    [[ "$k" == SH_EGRESS_TOKEN_* && "$want" != *" $k "* ]] && printf '%s\n' "$k"
    true
  done)"
  if [[ -n "$stale" ]]; then
    log "revoking the egress token of host(s) no longer listed: $(printf '%s' "$stale" | tr '\n' ' ')"
    patch="$(printf '%s\n' "$stale" | jq -Rnc '{data: ([inputs | {key: ., value: null}] | from_entries)}')"
    kc patch secret sbx-egress -n "$NS" --type=merge -p "$patch" >/dev/null
  fi
}

# The template hosts' Secret, sbx-template-hosts (SBX_TEMPLATE_STORE=1 only): one bearer per host
# (rand_hex), each generated once and kept, distinct from every egress and janitor token by
# construction (random). A host no longer listed has its token removed by an explicit null patch.
# Applied (empty when no host is listed) whenever the store is on: the control plane's projected
# credentials volume names it, and a missing Secret would keep the pod from starting.
ensure_store_secrets() {
  [[ -n "$STORE_ON" ]] || return 0
  local json id key tok stale patch k want=' ' names='' i=0
  json="$(secret_json sbx-template-hosts)"
  (
    for id in $STORE_HOSTS; do
      key="$(host_key "$id")"
      tok="$(json_value "$json" "$key")"
      [[ -n "$tok" ]] || { log "generating the template host token of host $id"; tok="$(rand_hex)"; }
      export "S_$i=$tok"
      names+=" $key"
      i=$((i + 1))
    done
    # shellcheck disable=SC2086 # one argument per key; the names are validated identifiers
    apply_secret sbx-template-hosts $names
  )
  for id in $STORE_HOSTS; do want+="$(host_key "$id") "; done
  stale="$(printf '%s' "$json" | jq -r '.data // {} | keys[]' | while read -r k; do
    [[ "$k" == SH_HOST_TOKEN_* && "$want" != *" $k "* ]] && printf '%s\n' "$k"
    true
  done)"
  if [[ -n "$stale" ]]; then
    log "revoking the template host token of host(s) no longer listed: $(printf '%s' "$stale" | tr '\n' ' ')"
    patch="$(printf '%s\n' "$stale" | jq -Rnc '{data: ([inputs | {key: ., value: null}] | from_entries)}')"
    kc patch secret sbx-template-hosts -n "$NS" --type=merge -p "$patch" >/dev/null
  fi
}

# apply_configmap NAME KEY=VALUE...: non-secret settings, so the values may appear in jq's argv
# (never kubectl's). Server-side apply with the one field manager: a key dropped from the list is
# removed, as SH_SANDBOX_EXEC_CA is once the exec certificate is issued.
apply_configmap() {
  local name="$1"
  shift
  jq -n --arg name "$name" --arg ns "$NS" \
    '{apiVersion: "v1", kind: "ConfigMap", metadata: {name: $name, namespace: $ns},
      data: ([$ARGS.positional[] | index("=") as $i | {key: .[:$i], value: .[$i + 1:]}] | from_entries)}' \
    --args "$@" | kc apply --server-side --force-conflicts --field-manager=sbx-setup -f - >/dev/null
}

# The relay control listener's bearer, moca-relay-release (unless SBX_RELEASE_CONTROL=0, #338, #879):
# MOCA_RELAY_RELEASE_TOKEN (rand_hex), generated once and kept, in a Secret of its own so it can
# rotate (delete the key and re-run) without moving moca-mu1: it can only release, and only the
# relay and the control plane mount it. It must differ from every other bearer either pod holds --
# the relay refuses to boot on one equal to its attach or exec tokens, the control plane on one equal
# to its janitor, installer, exchange, egress or host tokens -- so a fresh one is drawn again on a
# clash and a kept one that clashes is refused, naming keys only. Runs after every other Secret's.
# in_lines VALUE LINES: VALUE is one of LINES. A builtin loop, so no value reaches an argv (a grep
# would carry it in its pattern).
in_lines() {
  local l
  while IFS= read -r l; do [[ "$l" != "$1" ]] || return 0; done <<<"$2"
  return 1
}
ensure_release_secret() {
  [[ -n "$RELEASE_ON" ]] || return 0
  local json tok others s
  json="$(secret_json moca-relay-release)"
  tok="$(json_value "$json" MOCA_RELAY_RELEASE_TOKEN)"
  # Every other bearer's value, one per line, from the Secrets that hold them (never logged).
  others="$(for s in moca-relay moca-relay-sandbox-tokens moca-mu1 sbx-egress sbx-template-hosts; do
    secret_json "$s" | jq -r '.data // {} | to_entries[] |
      select(.key | test("^(SH_RELAY_TOKEN|MOCA_RELAY_EXEC_TOKEN|SH_JANITOR_TOKEN|SH_INSTALLER_TOKEN|SH_EXCHANGE_TOKEN|SH_EGRESS_TOKEN_.*|SH_HOST_TOKEN_.*)$") or ($s == "moca-relay-sandbox-tokens")) |
      .value | @base64d' --arg s "$s"
  done)"
  if [[ -n "$tok" ]]; then
    [[ "$tok" =~ ^[[:graph:]]{32,}$ ]] ||
      die 'moca-relay-release MOCA_RELAY_RELEASE_TOKEN is not 32+ printable characters: delete the key and re-run (this rotates it)'
    ! in_lines "$tok" "$others" ||
      die 'moca-relay-release MOCA_RELAY_RELEASE_TOKEN equals another bearer of the relay or the control plane: delete the key and re-run (this rotates it)'
  else
    log 'generating the relay release token (MOCA_RELAY_RELEASE_TOKEN)'
    tok="$(rand_hex)"
    while in_lines "$tok" "$others"; do tok="$(rand_hex)"; done
  fi
  (
    export S_0="$tok"
    apply_secret moca-relay-release MOCA_RELAY_RELEASE_TOKEN
  )
}

# The test users' shared secret, moca-test-users (ADR-0045; SBX_TEST_USERS > 0 only): one random
# printable line, generated once and kept, like the janitor's token. A Secret of its own because the
# control plane's credentials volume projects it as an OPTIONAL source (base/control-plane.yaml): an
# absent file reads as unset, an empty key would crash-loop identity.ts at boot. Off, the Secret is
# deleted, so the file is absent again -- exactly the shape the base's comment promises.
ensure_test_users() {
  if [[ "$TEST_USERS" == 0 ]]; then
    if [[ -n "$(secret_json moca-test-users)" ]]; then
      log 'deleting moca-test-users (SBX_TEST_USERS is 0 or unset)'
      kc delete secret moca-test-users -n "$NS" >/dev/null
    fi
    return 0
  fi
  local json sec
  json="$(secret_json moca-test-users)"
  sec="$(json_value "$json" SH_TEST_USER_SECRET)"
  if [[ -z "$sec" ]]; then
    log 'generating the test-user secret (SH_TEST_USER_SECRET)'
    sec="$(openssl rand -base64 48 | tr -d '\n')"
  fi
  # identity.ts TEST_USER_SECRET_MIN_CHARS is 16; 32+ printable, no space, is the janitor token's
  # shape, and this secret guards a login the same way.
  [[ "$sec" =~ ^[[:graph:]]{32,}$ ]] ||
    die 'moca-test-users SH_TEST_USER_SECRET is not 32+ printable characters: delete the Secret and re-run (this rotates it)'
  (
    export S_0="$sec"
    apply_secret moca-test-users SH_TEST_USER_SECRET
  )
}

# moca-settings (the keys base/control-plane.yaml reads) and sbx-settings (the sandbox profile's and
# the relay's), then two hashes of what each pod reads at boot (write_overlay stamps them, so a change
# rolls the pod that reads it): SETTINGS_HASH, the control plane's, covers every setting the control
# plane reads, the public keyset, the certificates and moca-mu1's keys; RELAY_HASH covers only the
# relay's (ocp-sbx/patch-relay.yaml: the issuer and the in-flight cap) with the keyset and the certificates. So a template, subject or quota
# change rolls the control plane alone and leaves running Execs be (docs/operate/sandbox-service/runbook.md §5), and a
# relay-only setting (the in-flight cap) rolls the relay alone (#1214). Runs after route_cert: it reads exec-ca.crt.
ensure_settings() {
  local ca='' moca sbx relay relay_only keys attach_crt exec_crt moca_crt mu1 egress hosts release
  [[ ! -f "$GEN/exec-ca.crt" ]] || ca="$(cat "$GEN/exec-ca.crt")"
  # The TTLs are '' (the control plane's defaults); the base reads both keys, so both must exist.
  # The identity block follows the provider: github writes only the client id (an empty
  # SH_IDENTITY_PROVIDER is the control plane's github default, exactly as the base renders a
  # GitHub stack), oidc writes the four keys the base's env wiring reads (the client secret is a
  # file under CREDENTIALS_DIRECTORY, from the operator's moca-oidc Secret, never a setting).
  # The github array is byte-identical to the pre-oidc one, so a GitHub deployment's settings hash
  # does not move.
  if [[ "$SBX_IDENTITY_PROVIDER" == github ]]; then
    moca=("SH_GITHUB_CLIENT_ID=$SBX_GITHUB_CLIENT_ID" "SH_ADMIN_SUBJECTS=${SBX_ADMIN_SUBJECTS:-}"
      'SH_API_TOKEN_TTL_SECONDS=' 'SH_SESSION_TOKEN_TTL_SECONDS=')
  else
    # SH_GITHUB_CLIENT_ID stays, empty: the base's env ref for it is not optional, so the key must
    # exist, and the control plane ignores it on an oidc deployment (it refuses a VALUE only when
    # the provider is github).
    moca=("SH_GITHUB_CLIENT_ID=" "SH_ADMIN_SUBJECTS=${SBX_ADMIN_SUBJECTS:-}" 'SH_API_TOKEN_TTL_SECONDS='
      'SH_SESSION_TOKEN_TTL_SECONDS=' "SH_IDENTITY_PROVIDER=oidc" "SH_OIDC_ISSUER=$SBX_OIDC_ISSUER"
      "SH_OIDC_CLIENT_ID=$SBX_OIDC_CLIENT_ID" "SH_OIDC_REDIRECT_URI=$SBX_OIDC_REDIRECT_URI")
    [[ -z "${SBX_OIDC_SCOPE:-}" ]] || moca+=("SH_OIDC_SCOPE=$SBX_OIDC_SCOPE")
    # Login-time enrollment from the id_token's group claim (#1282): the claim that carries
    # the user's groups (w3id emits `groups2`), the group whose membership means "may enroll",
    # and optionally the group whose membership means "admin". Written only when set, so an
    # off run's apply prunes the keys again; the control plane reads the claim at login and
    # never writes the store.
    [[ -z "${SBX_OIDC_GROUP_CLAIM:-}" ]] || moca+=("SH_OIDC_GROUP_CLAIM=$SBX_OIDC_GROUP_CLAIM")
    [[ -z "${SBX_OIDC_ENROLL_GROUP:-}" ]] || moca+=("SH_OIDC_ENROLL_GROUP=$SBX_OIDC_ENROLL_GROUP")
    # The client address behind the Route (#716, #937): the per-source login bound keys on the
    # X-Forwarded-For entry the sbx-api Route appends, so the hop count is 1 unless the operator
    # sets another (the control plane's own default, 0, would key every login by the router's
    # address). An empty bound is the control plane's default. GitHub logins have no per-source
    # bound, so the github array above stays as it was.
    moca+=("SH_TRUSTED_PROXY_HOPS=${SBX_TRUSTED_PROXY_HOPS:-1}"
      "SH_OIDC_MAX_PENDING_PER_SOURCE=${SBX_OIDC_MAX_PENDING_PER_SOURCE:-}")
  fi
  # Combined: the keys the base's control plane reads beside these (base/control-plane.yaml), with
  # the harness's public URL the supervisor Route serves; no operator key fallback, no tiers.
  [[ -z "$COMBINED" ]] || moca+=("SH_PUBLIC_HARNESS_URL=https://$SBX_MOCA_HOST" 'SH_ALLOW_OPERATOR_FALLBACK=false'
    'SH_SANDBOX_TIERS=' 'SH_SANDBOX_DEFAULT_TIER=' 'SH_MODEL_CATALOG_HOSTS=' 'SH_TEST_USERS=0')
  # SBX0: the count mounts the test-login route (#1023) and bounds which test:<n> exists. Written
  # only with test users on, so an off run is byte-identical to today's (the base's env ref for
  # SH_TEST_USERS is optional; absent reads as 0 in the control plane) and a later off run's apply
  # prunes the key again.
  [[ -n "$COMBINED" || "$TEST_USERS" == 0 ]] || moca+=("SH_TEST_USERS=$TEST_USERS")
  sbx=("SH_ALLOWED_SUBJECTS=$SBX_ALLOWED_SUBJECTS" "SH_SANDBOX_TEMPLATES=$TEMPLATES_JSON"
    "SH_SANDBOX_EXEC_ENDPOINT=$SBX_EXEC_HOST:443" 'SH_SANDBOX_TOKEN_ISSUER=sbx-control-plane'
    "SH_SANDBOX_LIFETIME_SECONDS=$LIFETIME_S")
  # Absent with test users not enrolled: the control plane's default (off). apply_configmap's
  # server-side apply removes the key on a re-run that turns enrollment off, so an off run is not
  # sticky.
  [[ -z "$TEST_USERS_ENROLLED" ]] || sbx+=("SH_SANDBOX_TEST_USERS_ENROLLED=true")
  # Absent unless set: the control plane's default (16), and a default run's ConfigMap and hash are
  # what they were before the setting existed.
  [[ -z "${SBX_MAX_CONCURRENT_CREATES:-}" ]] ||
    sbx+=("SH_SANDBOX_MAX_CONCURRENT_CREATES=$SBX_MAX_CONCURRENT_CREATES")
  # Absent with SBX_MAX_LIFETIME_DAYS=off: idle lifetimes stay off (the absolute lifetime).
  [[ -z "$MAX_LIFETIME_S" ]] || sbx+=("SH_SANDBOX_MAX_LIFETIME_SECONDS=$MAX_LIFETIME_S")
  sbx+=("SH_SANDBOX_TOKEN_TTL_SECONDS=$TOKEN_TTL_S"
    "SH_SANDBOX_RETENTION_SECONDS=$RETENTION_S" "SH_SANDBOX_MAX_PER_SUBJECT=$SBX_MAX_PER_SUBJECT"
    "SH_SANDBOX_MAX_TOTAL=$SBX_MAX_TOTAL"
    "SH_SANDBOX_MODES_ALLOWED=$SBX_MODES_ALLOWED" "SH_SANDBOX_IDLE_CEILING_S=$SBX_IDLE_CEILING_S"
    "SH_SANDBOX_CACHE_DROP_CEILING_S=$SBX_LEASE_CACHE_DROP_CEILING_S")
  [[ -z "$ca" ]] || sbx+=("SH_SANDBOX_EXEC_CA=$ca")
  [[ -z "$STORE_ON" ]] || sbx+=("SH_TEMPLATE_HOSTS=$STORE_HOSTS_JSON")
  # Worker tokens (template auto-install design §8.1): written only with auto-install on, so an off
  # run's ConfigMap and hashes are today's (absent reads as off in both readers, and the overlays'
  # refs are optional); the server-side apply prunes the keys again when it is turned off. The relay
  # reads the same key (below), so the two roll together. The lifetime only when set (the control
  # plane's default, 7 days, otherwise); the relay never reads it.
  if [[ -n "$AUTO_INSTALL" ]]; then
    sbx+=('SH_WORKER_TOKENS=1')
    [[ -z "${SBX_WORKER_TOKEN_TTL_S:-}" ]] || sbx+=("SH_WORKER_TOKEN_TTL_SECONDS=$SBX_WORKER_TOKEN_TTL_S")
  fi
  if [[ -n "$EGRESS_ON" ]]; then
    sbx+=("SH_EGRESS_HOSTS=$EGRESS_HOSTS_JSON")
    [[ -z "${SBX_EGRESS_CREDENTIAL_TTL_SECONDS:-}" ]] || sbx+=("SH_EGRESS_CREDENTIAL_TTL_SECONDS=$SBX_EGRESS_CREDENTIAL_TTL_SECONDS")
    # The Vault store's connection settings (moca#823). Only VAULT_ADDR is required: the mount and the
    # path have code defaults the Component leaves optional, so an unset key is the default rather than
    # a refusal. The TOKEN is never here -- it is a file a Vault Agent writes (VAULT_TOKEN_FILE).
    if [[ "$EGRESS_STORE" == vault ]]; then
      sbx+=("VAULT_ADDR=$SBX_VAULT_ADDR")
      [[ -z "${SBX_VAULT_KV_MOUNT:-}" ]] || sbx+=("SH_VAULT_KV_MOUNT=$SBX_VAULT_KV_MOUNT")
      [[ -z "${SBX_VAULT_PATH:-}" ]] || sbx+=("SH_VAULT_PATH=$SBX_VAULT_PATH")
      [[ -z "${SBX_VAULT_NAMESPACE:-}" ]] || sbx+=("VAULT_NAMESPACE=$SBX_VAULT_NAMESPACE")
    fi
  fi
  # Keys only the relay reads (#1214): in sbx-settings, which both pods read key by key, but in
  # RELAY_HASH alone, so changing one rolls the relay and leaves the control plane be. The control
  # plane never maps them (ocp-sbx/patch-control-plane.yaml); setup.test.sh checks that every key
  # it does map is in SETTINGS_HASH, so a control-plane key cannot move here unnoticed.
  relay_only=("SH_SANDBOX_MAX_INFLIGHT=$SBX_MAX_INFLIGHT")
  apply_configmap moca-settings "${moca[@]}"
  apply_configmap sbx-settings "${sbx[@]}" "${relay_only[@]}"
  # Captured first, so a failing `kubectl get` stops the run (errexit) rather than hashing without it.
  # The certificates are in the hash because ghostunnel reads its own only at start: a renewed one
  # must roll the relay, or it keeps serving the old one until that expires.
  keys="$(secret_json sbx-token-keys)"
  attach_crt="$(secret_json moca-relay-tls)"
  exec_crt="$(secret_json sbx-exec-tls)"
  moca_crt=''
  [[ -z "$COMBINED" ]] || moca_crt="$(secret_json moca-supervisor-tls)"
  # moca-mu1's data is hashed too (names and base64 values, sorted, never logged): the control plane
  # reads its signing key, janitor token and installer token once at start, so a rotated one (a key
  # deleted and re-run, ensure_signing_key) must roll it, or it keeps accepting the old token (#939).
  # The hash is a truncated sha256 over secret values, the precedent sbx-egress and the template
  # hosts' Secret already set below: over high-entropy keys, 16 hex characters reveal nothing usable.
  # With egress on, the Secret's data is hashed too (names and base64 values, sorted): a new host
  # token or KEK changes the pod template, so the control plane rolls and rereads its files.
  # With the store on, the host tokens' Secret likewise: a new or revoked host token rolls it.
  # With the release listener on (#338), moca-relay-release goes into BOTH hashes, as both pods read
  # its token at boot: a rotated one rolls each, and moca-mu1's data (and so its line here) is
  # untouched. Off, neither hash has the line, so both are exactly as before.
  # With test users on (ADR-0045), moca-test-users likewise: the control plane reads its shared
  # secret once at start, so a rotated one (the Secret deleted and re-run) must roll it. Off, the
  # line is absent, so a deployment that never had test users hashes exactly as before.
  mu1="$(secret_json moca-mu1 | jq -cS '.data // {}')"
  egress='' hosts='' release='' testusers=''
  [[ "$TEST_USERS" == 0 ]] || testusers="$(secret_json moca-test-users | jq -cS '.data // {}')"
  [[ -z "$EGRESS_ON" ]] || egress="$(secret_json sbx-egress | jq -cS '.data // {}')"
  [[ -z "$STORE_ON" ]] || hosts="$(secret_json sbx-template-hosts | jq -cS '.data // {}')"
  [[ -z "$RELEASE_ON" ]] || release="$(secret_json moca-relay-release | jq -cS '.data // {}')"
  SETTINGS_HASH="$({
    printf '%s\n' "${moca[@]}" "${sbx[@]}"
    json_value "$keys" PUBLIC_KEYS
    json_value "$attach_crt" tls.crt
    json_value "$exec_crt" tls.crt
    [[ -z "$COMBINED" ]] || json_value "$moca_crt" tls.crt
    printf '%s\n' "$mu1"
    [[ -z "$EGRESS_ON" ]] || printf '%s\n' "$egress"
    [[ -z "$STORE_ON" ]] || printf '%s\n' "$hosts"
    [[ -z "$RELEASE_ON" ]] || printf '%s\n' "$release"
    [[ "$TEST_USERS" == 0 ]] || printf '%s\n' "$testusers"
  } | openssl dgst -sha256 -hex | awk '{print substr($NF, 1, 16)}')"
  [[ "$SETTINGS_HASH" =~ ^[0-9a-f]{16}$ ]] || die 'could not hash the settings (openssl dgst)'
  # The relay's env from sbx-settings, by key, as patch-relay.yaml names them.
  relay=('SH_SANDBOX_TOKEN_ISSUER=sbx-control-plane' "${relay_only[@]}")
  [[ -z "$AUTO_INSTALL" ]] || relay+=('SH_WORKER_TOKENS=1')
  RELAY_HASH="$({
    printf '%s\n' "${relay[@]}"
    json_value "$keys" PUBLIC_KEYS
    json_value "$attach_crt" tls.crt
    json_value "$exec_crt" tls.crt
    [[ -z "$RELEASE_ON" ]] || printf '%s\n' "$release"
  } | openssl dgst -sha256 -hex | awk '{print substr($NF, 1, 16)}')"
  [[ "$RELAY_HASH" =~ ^[0-9a-f]{16}$ ]] || die 'could not hash the relay settings (openssl dgst)'
}

# route_cert SECRET HOST CERT KEY CAFILE: install the operator's certificate, or make a self-signed one
# once and keep it. CAFILE receives the certificate whenever it is self-issued (subject == issuer),
# so bundles can carry it; it is removed when an issued certificate is installed.
route_cert() {
  local secret="$1" host="$2" cert="$3" key="$4" ca="$5" json crt dir
  mkdir -p "$(dirname "$ca")"
  if [[ -n "$cert" ]]; then
    log "installing the $secret certificate from $cert"
    kc create secret tls "$secret" -n "$NS" --cert="$cert" --key="$key" --dry-run=client -o json |
      kc apply --server-side --force-conflicts --field-manager=sbx-setup -f - >/dev/null
  else
    # Captured first, so a failing `kubectl get` stops the run (errexit). Tested inside [[ ]], a
    # transient API or RBAC error would read as "no Secret" and replace the certificate every
    # bundle already handed out trusts.
    json="$(secret_json "$secret")"
    if [[ -z "$json" ]]; then
      dir="$(mktemp -d)"
      (
        trap 'rm -rf "$dir"' EXIT
        chmod 700 "$dir"
        openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=$host" \
          -addext "subjectAltName=DNS:$host" -keyout "$dir/tls.key" -out "$dir/tls.crt" 2>"$dir/err" ||
          { cat "$dir/err" >&2; die "openssl could not create the self-signed certificate for $host"; }
        kc create secret tls "$secret" -n "$NS" --cert="$dir/tls.crt" --key="$dir/tls.key" --dry-run=client -o json |
          kc apply --server-side --force-conflicts --field-manager=sbx-setup -f - >/dev/null
      )
      log "WARNING: no certificate given for $host: using a self-signed one, shipped in every bundle"
    fi
  fi
  json="$(secret_json "$secret")"
  crt="$(json_value "$json" tls.crt)"
  [[ -n "$crt" ]] || die "$secret has no tls.crt"
  if [[ "$(printf '%s\n' "$crt" | openssl x509 -noout -subject_hash)" == "$(printf '%s\n' "$crt" | openssl x509 -noout -issuer_hash)" ]]; then
    printf '%s\n' "$crt" >"$ca"
  else
    rm -f "$ca"
  fi
}

image_entry() {
  local from="$1" ref="$2" name tag=''
  if [[ "$ref" == *@* ]]; then
    # repo:tag@sha256:... -- the digest pins the image; a tag left in newName renders an invalid ref.
    name="${ref%@*}"
    [[ "${name##*/}" != *:* ]] || name="${name%:*}"
    printf '  - name: %s\n    newName: %s\n    digest: %s\n' "$from" "$name" "${ref#*@}"
    return 0
  fi
  name="$ref"
  if [[ "${ref##*/}" == *:* ]]; then name="${ref%:*}"; tag="${ref##*:}"; fi
  printf '  - name: %s\n    newName: %s\n' "$from" "$name"
  [[ -z "$tag" ]] || printf '    newTag: %s\n' "$tag"
}

write_overlay() {
  mkdir -p "$GEN"
  # From before the API Route certificate was patched in by api_route_cert: it held the key.
  rm -f "$GEN/api-route-tls.json"
  {
    printf '# GENERATED by deploy/sbx/setup.sh on every run. Do not edit; gitignored.\n'
    printf 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n'
    printf 'namespace: %s\nresources:\n  - %s\n' "$NS" "$OVERLAY_REL"
    # The combined overlay already holds the template store (and refuses egress, validate_profile).
    if [[ -z "$COMBINED" && ( -n "$EGRESS_ON" || -n "$STORE_ON" ) ]] || [[ -n "$RELEASE_ON" ]] ||
      [[ -n "$TEST_USERS_ENROLLED" ]]; then
      printf 'components:\n'
    fi
    if [[ -z "$COMBINED" ]] && [[ -n "$EGRESS_ON" || -n "$STORE_ON" ]]; then
      # Exactly one credential-store Component: both set SH_CREDENTIAL_STORE, so listing the two
      # would leave the later one deciding (moca#823). EGRESS_STORE is file unless asked otherwise.
      if [[ -n "$EGRESS_ON" ]]; then
        if [[ "$EGRESS_STORE" == vault ]]; then
          printf '  - %s/egress-credentials-vault\n' "$OVERLAY_REL"
        else
          printf '  - %s/egress-credentials\n' "$OVERLAY_REL"
        fi
      fi
      [[ -z "$STORE_ON" ]] || printf '  - %s/template-store\n' "$OVERLAY_REL"
    fi
    # The relay's control listener (#338), on either profile. It patches no projected source (every
    # overlay's credentials volume names moca-relay-release already), so its place in the list is free.
    [[ -z "$RELEASE_ON" ]] || printf '  - ../../k8s/base/relay-release-control\n'
    # Test-user enrollment (#1018), sandbox only (validate_profile refuses the knobs on combined).
    # The base already wires SH_TEST_USERS and the moca-test-users volume source, so this Component
    # alone is what the flag needs.
    [[ -z "$TEST_USERS_ENROLLED" ]] || printf '  - %s/test-users\n' "$OVERLAY_REL"
    printf 'patches:\n'
    printf '  - target: { kind: Route, name: moca-relay }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$SBX_ATTACH_HOST"
    printf '  - target: { kind: Route, name: sbx-exec }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$SBX_EXEC_HOST"
    printf '  - target: { kind: Route, name: %s }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$API_ROUTE" "$SBX_API_HOST"
    if [[ -n "$COMBINED" ]]; then
      printf '  - target: { kind: Route, name: moca }\n    patch: |-\n      - { op: replace, path: /spec/host, value: %s }\n' "$SBX_MOCA_HOST"
      # The supervisor reads the settings too (the public keyset, the exchange token): roll it with them.
      printf '  - target: { kind: Deployment, name: moca-supervisor }\n    patch: |-\n'
      printf '      - { op: add, path: /spec/template/metadata/annotations, value: { sbx.moca.dev/settings-hash: "%s" } }\n' "$SETTINGS_HASH"
      printf '  - target: { kind: StatefulSet, name: moca-sandbox }\n    patch: |-\n      - { op: replace, path: /spec/replicas, value: %s }\n' "$SBX_SANDBOX_REPLICAS"
      # ocp-combined's in-cluster addresses name its placeholder namespace; this one's, from here.
      combined_addresses
    fi
    # Both pods read their settings and keys only at boot: a new hash changes their pod templates,
    # so the apply rolls them, each on its own hash (ensure_settings). The control plane's template
    # has no annotations map; p4-relay gives the relay's one, so there this adds a key.
    printf '  - target: { kind: Deployment, name: moca-control-plane }\n    patch: |-\n'
    printf '      - { op: add, path: /spec/template/metadata/annotations, value: { sbx.moca.dev/settings-hash: "%s" } }\n' "$SETTINGS_HASH"
    # SBX_CP_MEMORY_MI (#1331): the limit, the request and the heap ceiling together, as a strategic
    # merge (containers and env merge by name, so the CPU values and the overlay's env stay). The
    # pinned NODE_OPTIONS wins over the entrypoint's three quarters. Unset, nothing is emitted and
    # the base's values render.
    if [[ -n "${SBX_CP_MEMORY_MI:-}" ]]; then
      printf '  - target: { kind: Deployment, name: moca-control-plane }\n    patch: |-\n'
      printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: moca-control-plane }\n'
      printf '      spec:\n        template:\n          spec:\n            containers:\n              - name: control-plane\n'
      printf '                resources: { requests: { memory: %sMi }, limits: { memory: %sMi } }\n' "$((SBX_CP_MEMORY_MI / 2))" "$SBX_CP_MEMORY_MI"
      printf '                env:\n                  - { name: NODE_OPTIONS, value: "--max-old-space-size=%s" }\n' "$SBX_CP_HEAP_MI"
    fi
    printf '  - target: { kind: Deployment, name: sandbox-relay }\n    patch: |-\n'
    printf '      - { op: add, path: /spec/template/metadata/annotations/sbx.moca.dev~1settings-hash, value: "%s" }\n' "$RELAY_HASH"
    # SBX_STORAGE_CLASS: one storageClassName on every claim this run renders, for a cluster with
    # no default StorageClass (without one, each PVC pends until an operator patches it by hand).
    # The template store's own knob (SBX_TEMPLATE_STORAGE_CLASS, defaulting to SBX_STORAGE_CLASS)
    # overrides it for that claim alone, so a multi-zone cluster can put the store on a
    # WaitForFirstConsumer class without changing the classes of claims that already exist. Each
    # patch targets a resource this run actually renders: a patch naming an absent PVC fails the
    # kustomize build, so each component's is emitted only when that component is on. The value is
    # quoted like the settings hashes above: a name the regex accepts but YAML would read as a
    # non-string (123, 1e3) must fail the render, not silently change type. Fresh claims only -- a
    # claim that already exists keeps the class it was created with, and the redis StatefulSet's
    # templates cannot change at all once it exists (check_storage_class refuses that before
    # anything is applied).
    local store_class="${SBX_TEMPLATE_STORAGE_CLASS:-${SBX_STORAGE_CLASS:-}}"
    if [[ -n "${SBX_STORAGE_CLASS:-}" ]]; then
      printf '  - target: { kind: StatefulSet, name: redis }\n    patch: |-\n      - { op: add, path: /spec/volumeClaimTemplates/0/spec/storageClassName, value: "%s" }\n' "$SBX_STORAGE_CLASS"
      # Mirrors rendered_pvc_claims: the vault store renders no credential PVC, so emitting the patch
      # would leave a target kustomize matches nothing for (it tolerates that silently, which is worse
      # than refusing -- the class would simply never be applied anywhere).
      if [[ -n "$EGRESS_ON" && "$EGRESS_STORE" != vault ]]; then
        printf '  - target: { kind: PersistentVolumeClaim, name: moca-sbx-credentials }\n    patch: |-\n      - { op: add, path: /spec/storageClassName, value: "%s" }\n' "$SBX_STORAGE_CLASS"
      fi
      # ocp-combined's own claim (pvc-credentials.yaml): the harness's file credential store.
      [[ -z "$COMBINED" ]] ||
        printf '  - target: { kind: PersistentVolumeClaim, name: moca-credentials }\n    patch: |-\n      - { op: add, path: /spec/storageClassName, value: "%s" }\n' "$SBX_STORAGE_CLASS"
    fi
    if [[ (-n "$STORE_ON" || -n "$COMBINED") && -n "$store_class" ]]; then
      printf '  - target: { kind: PersistentVolumeClaim, name: moca-sbx-templates }\n    patch: |-\n      - { op: add, path: /spec/storageClassName, value: "%s" }\n' "$store_class"
    fi
    printf 'images:\n'
    image_entry ghcr.io/rossoctl/moca "$SBX_IMAGE"
    [[ -z "$COMBINED" ]] || image_entry ghcr.io/rossoctl/moca-remote-worker "$SBX_SANDBOX_IMAGE"
    # The base names Valkey; an override renames that image, so the StatefulSet's pod spec is untouched.
    [[ -z "${SBX_REDIS_IMAGE:-}" ]] || image_entry docker.io/valkey/valkey "$SBX_REDIS_IMAGE"
  } >"$GEN/kustomization.yaml"
}

# The literal in-cluster addresses ocp-combined writes against its placeholder namespace
# (patch-addressing.yaml), as strategic-merge patches for this run's namespace. Printed inside
# write_overlay's `patches:` list. Each names the overlay's own namespace (COMBINED_PLACEHOLDER_NS):
# a strategic merge patch matches an object by the namespace it had before this overlay renamed it.
COMBINED_PLACEHOLDER_NS='moca-sbx-combined'
combined_addresses() {
  [[ "$NS" != "$COMBINED_PLACEHOLDER_NS" ]] || return 0
  printf '  - patch: |-\n'
  printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: moca-supervisor, namespace: %s }\n' "$COMBINED_PLACEHOLDER_NS"
  printf '      spec: { template: { spec: { containers: [ { name: supervisor, env: [\n'
  printf '        { name: SH_RELAY_ADDR, value: "sandbox-relay-exec.%s.svc:9444" },\n' "$NS"
  printf '        { name: SH_CONTROL_PLANE_URL, value: "http://moca-control-plane.%s.svc:8080" } ] } ] } } }\n' "$NS"
  printf '  - patch: |-\n'
  printf '      apiVersion: apps/v1\n      kind: Deployment\n      metadata: { name: moca-control-plane, namespace: %s }\n' "$COMBINED_PLACEHOLDER_NS"
  printf '      spec: { template: { spec: { containers: [ { name: control-plane, env: [\n'
  printf '        { name: SH_SANDBOX_NAMESPACE, value: "%s" } ] } ] } } }\n' "$NS"
  printf '  - patch: |-\n'
  printf '      apiVersion: apps/v1\n      kind: StatefulSet\n      metadata: { name: moca-sandbox, namespace: %s }\n' "$COMBINED_PLACEHOLDER_NS"
  printf '      spec: { template: { spec: { containers: [ { name: sandbox, env: [\n'
  printf '        { name: RELAY_ADDR, value: "sandbox-relay-attach.%s.svc:9443" } ] } ] } } }\n' "$NS"
}

# The API Route's operator certificate, patched onto the live Route rather than put in the overlay:
# client-side `apply -k` would copy the key into the last-applied-configuration annotation, and the
# overlay would keep it on disk. The patch is read from a 0700 temp dir, never argv. A later apply
# leaves the fields alone (they are not in its last-applied), and without a certificate they are
# removed, so the Route returns to the router's default. Namespace readers (`view`) can still read a
# Route's spec.tls.key: that is how OpenShift Routes carry an edge key.
api_route_cert() {
  local dir
  if [[ -z "${SBX_API_TLS_CERT:-}" ]]; then
    kc patch route "$API_ROUTE" -n "$NS" --type=merge -p '{"spec":{"tls":{"certificate":null,"key":null}}}' >/dev/null
    return 0
  fi
  dir="$(mktemp -d)"
  (
    trap 'rm -rf "$dir"' EXIT
    chmod 700 "$dir"
    jq -n --rawfile c "$SBX_API_TLS_CERT" --rawfile k "$SBX_API_TLS_KEY" \
      '{spec: {tls: {certificate: $c, key: $k}}}' >"$dir/patch.json"
    kc patch route "$API_ROUTE" -n "$NS" --type=merge --patch-file="$dir/patch.json" >/dev/null
  )
}

apply_stack() {
  kc apply -k "$GEN" >/dev/null
  api_route_cert
  kc rollout status statefulset/redis -n "$NS" --timeout=300s
  kc rollout status deployment/sandbox-relay -n "$NS" --timeout=300s
  remove_exec_token
  kc rollout status deployment/moca-control-plane -n "$NS" --timeout=300s
  [[ -z "$COMBINED" ]] || kc rollout status deployment/moca-supervisor -n "$NS" --timeout=300s
}

write_bundles() {
  local json d id tok
  json="$(secret_json moca-relay-sandbox-tokens)"
  for d in "$GEN"/workers/*/; do
    [[ -d "$d" ]] || continue
    id="$(basename "$d")"
    [[ " $SBX_WORKERS " == *" $id "* ]] || { log "deleting the bundle of worker $id"; rm -rf "$d"; }
  done
  (
    umask 077
    for id in $SBX_WORKERS; do
      d="$GEN/workers/$id"
      tok="$(json_value "$json" "$id")"
      [[ -n "$tok" ]] || die "moca-relay-sandbox-tokens has no token for worker $id: re-run setup.sh"
      mkdir -p "$d"
      # SH_WORKSPACE_IDLE: the maximum lifetime plus two days (idle-lifetime spec §6.2); install-host.sh takes it from here.
      # SH_LEASE_IDLE_CEILING_S: the control plane's SH_SANDBOX_IDLE_CEILING_S, so both clamp alike.
      # SH_LEASE_CACHE_DROP_S: SBX_LEASE_CACHE_DROP_S, the workers' alone (#1011).
      # SH_LEASE_CACHE_DROP_CEILING_S: the control plane's SH_SANDBOX_CACHE_DROP_CEILING_S, likewise.
      # SH_LEASE_FPR_ORDER: SBX_LEASE_FPR_ORDER, likewise the workers' alone (#1349).
      # SH_LEASE_HINTS and SH_LEASE_TIMING: SBX_LEASE_HINTS and SBX_LEASE_TIMING, likewise, and only
      # when not off or unset, so a deployment that never sets them keeps its bundles (and the host
      # agents' defaults digest) unchanged.
      printf 'RELAY_ADDR=%s:443\nRELAY_TLS=true\nSANDBOX_ID=%s\nSANDBOX_TOKEN=%s\nSH_WORKSPACE_IDLE=%sh\nSH_WORKSPACE_IMAGE_MB=%s\nSH_LEASE_IDLE_CEILING_S=%s\nSH_LEASE_CACHE_DROP_S=%s\nSH_LEASE_CACHE_DROP_CEILING_S=%s\nSH_LEASE_FPR_ORDER=%s\n%s' \
        "$SBX_ATTACH_HOST" "$id" "$tok" "$WORKSPACE_IDLE_H" "$SBX_WORKSPACE_IMAGE_MB" "$SBX_IDLE_CEILING_S" "$SBX_LEASE_CACHE_DROP_S" "$SBX_LEASE_CACHE_DROP_CEILING_S" "$SBX_LEASE_FPR_ORDER" "$LEASE_HINTS_LINE" >"$d/worker.env"
      if [[ -f "$GEN/attach-ca.crt" ]]; then cp "$GEN/attach-ca.crt" "$d/relay-ca.crt"; else rm -f "$d/relay-ca.crt"; fi
    done
    chmod 700 "$GEN" "$GEN"/workers "$GEN"/workers/* 2>/dev/null || true
  )
  write_janitor_bundle
  write_egress_bundles
  write_store_bundles
  log "worker bundles: $GEN/workers/<id>  (copy to the KVM host, run deploy/sbx/install-host.sh, delete the copy)"
  log "janitor bundle: $GEN/janitor  (copy to every KVM host, run deploy/sbx/install-host.sh --janitor, delete the copy)"
  [[ -z "${HOSTS_TO_REINSTALL:-}" ]] || if [[ -n "$IDLE_LOWERED_FROM_DAYS" ]]; then
    log "WARNING: $REINSTALL_SETTINGS changed, with a lower SH_WORKSPACE_IDLE: re-run deploy/sbx/install-host.sh on the host of each of: $HOSTS_TO_REINSTALL only after the old maximum ($IDLE_LOWERED_FROM_DAYS days) has passed since $IDLE_LOWERED_BY"
  else
    log "WARNING: $REINSTALL_SETTINGS changed: re-run deploy/sbx/install-host.sh now on the host of each of: $HOSTS_TO_REINSTALL"
  fi
}

# The host janitor's bundle (spec §8.1, §8.3): janitor.env (the API URL and the wait, in seconds;
# no secret), janitor.token (the bearer alone, no newline) and, with SBX_API_CA_FILE, api-ca.crt.
# The token is re-read from the Secret: ensure_signing_key ran in a subshell. It reaches the file
# through the printf builtin, never argv.
write_janitor_bundle() {
  local d="$GEN/janitor" jtok
  jtok="$(json_value "$(secret_json moca-mu1)" SH_JANITOR_TOKEN)"
  [[ -n "$jtok" ]] || die 'moca-mu1 has no SH_JANITOR_TOKEN: re-run setup.sh'
  (
    umask 077
    mkdir -p "$d"
    chmod 700 "$d"
    printf 'SBX_API_URL=https://%s\nSBX_JANITOR_AGE=%s\n' "$SBX_API_HOST" "$JANITOR_AGE_S" >"$d/janitor.env"
    printf '%s' "$jtok" >"$d/janitor.token"
    chmod 600 "$d/janitor.env" "$d/janitor.token"
    if [[ -n "${SBX_API_CA_FILE:-}" ]]; then
      cp "$SBX_API_CA_FILE" "$d/api-ca.crt.new" && chmod 600 "$d/api-ca.crt.new" && mv "$d/api-ca.crt.new" "$d/api-ca.crt"
    else
      rm -f "$d/api-ca.crt"
    fi
  )
}

# The egress bundle of each host (spec §6.2; install-host.sh --egress): egress.env (the API URL; no
# secret), egress.token (the host's bearer alone, no newline) and, with SBX_API_CA_FILE, api-ca.crt.
# Tokens are re-read from the Secret (ensure_egress_secrets ran in a subshell) and reach the files
# through the printf builtin, never argv. A host no longer listed loses its directory.
write_egress_bundles() {
  [[ -n "$EGRESS_ON" ]] || return 0
  local json d id tok
  json="$(secret_json sbx-egress)"
  for d in "$GEN"/egress/*/; do
    [[ -d "$d" ]] || continue
    id="$(basename "$d")"
    [[ " $EGRESS_IDS " == *" $id "* ]] || { log "deleting the egress bundle of host $id"; rm -rf "$d"; }
  done
  (
    umask 077
    for id in $EGRESS_IDS; do
      d="$GEN/egress/$id"
      tok="$(json_value "$json" "$(egress_key "$id")")"
      [[ "$tok" =~ ^[0-9a-f]{64}$ ]] || die "sbx-egress has no valid token for host $id: re-run setup.sh"
      mkdir -p "$d"
      chmod 700 "$GEN/egress" "$d"
      printf 'MOCA_EGRESS_CREDENTIALS_URL=https://%s\n' "$SBX_API_HOST" >"$d/egress.env"
      printf '%s' "$tok" >"$d/egress.token"
      chmod 600 "$d/egress.env" "$d/egress.token"
      if [[ -n "${SBX_API_CA_FILE:-}" ]]; then
        cp "$SBX_API_CA_FILE" "$d/api-ca.crt.new" && chmod 600 "$d/api-ca.crt.new" && mv "$d/api-ca.crt.new" "$d/api-ca.crt"
      else
        rm -f "$d/api-ca.crt"
      fi
    done
  )
  for id in $EGRESS_IDS; do
    log "egress bundle: $GEN/egress/$id  (copy to host $id, run deploy/sbx/install-host.sh --egress on it, delete the copy)"
  done
}

# The host-agent bundle of each template host (docs/operate/sandbox-service/template-hosts.md): host-agent.env (the API URL,
# the host id and SBX_AGENT_INSTALL; no secret), host-agent.token (the host's bearer alone, no
# newline) and, with SBX_API_CA_FILE, api-ca.crt. With auto-install on (template auto-install design
# §4.4) also worker-defaults.env, the settings install-host.sh --agent gives every worker the agent
# installs (exactly its eight keys, plus SH_LEASE_HINTS and SH_LEASE_TIMING when set: the worker
# bundles' values, less a worker's id and token), and relay-ca.crt with a self-signed attach
# certificate; off, those two are removed. On the host, the env and token go to /etc/sbx/,
# worker-defaults.env and relay-ca.crt to /etc/sbx/host-agent/ (the agent's SBX_AGENT_BUNDLE). A
# host no longer listed loses its directory.
write_store_bundles() {
  [[ -n "$STORE_ON" ]] || return 0
  local json d id tok where
  json="$(secret_json sbx-template-hosts)"
  for d in "$GEN"/host-agent/*/; do
    [[ -d "$d" ]] || continue
    id="$(basename "$d")"
    [[ " $STORE_HOSTS " == *" $id "* ]] || { log "deleting the host-agent bundle of host $id"; rm -rf "$d"; }
  done
  (
    umask 077
    for id in $STORE_HOSTS; do
      d="$GEN/host-agent/$id"
      tok="$(json_value "$json" "$(host_key "$id")")"
      [[ "$tok" =~ ^[0-9a-f]{64}$ ]] || die "sbx-template-hosts has no valid token for host $id: re-run setup.sh"
      mkdir -p "$d"
      chmod 700 "$GEN/host-agent" "$d"
      # SBX_ACTIVE_LIMIT: 0 (unset) would run no template worker on the host (runbook).
      # BUILD_VM_MEMORY_BOUND: required on a build host, so a build its VMs' bound cannot reach fails
      # rather than running unbounded (#1320).
      printf 'SBX_API_URL=https://%s\nSBX_HOST_ID=%s\nSBX_ACTIVE_LIMIT=%s\nSBX_AGENT_INSTALL=%s\nBUILD_VM_MEMORY_BOUND=%s\n' \
        "$SBX_API_HOST" "$id" "${SBX_HOST_ACTIVE_LIMIT:-8}" "${AUTO_INSTALL:-0}" "${SBX_BUILD_VM_MEMORY_BOUND:-required}" >"$d/host-agent.env"
      printf '%s' "$tok" >"$d/host-agent.token"
      chmod 600 "$d/host-agent.env" "$d/host-agent.token"
      if [[ -n "$AUTO_INSTALL" ]]; then
        # The same values as write_bundles' worker.env (keep the two in step).
        printf 'RELAY_ADDR=%s:443\nRELAY_TLS=true\nSH_WORKSPACE_IDLE=%sh\nSH_WORKSPACE_IMAGE_MB=%s\nSH_LEASE_IDLE_CEILING_S=%s\nSH_LEASE_CACHE_DROP_S=%s\nSH_LEASE_CACHE_DROP_CEILING_S=%s\nSH_LEASE_FPR_ORDER=%s\n%s' \
          "$SBX_ATTACH_HOST" "$WORKSPACE_IDLE_H" "$SBX_WORKSPACE_IMAGE_MB" "$SBX_IDLE_CEILING_S" "$SBX_LEASE_CACHE_DROP_S" "$SBX_LEASE_CACHE_DROP_CEILING_S" "$SBX_LEASE_FPR_ORDER" "$LEASE_HINTS_LINE" >"$d/worker-defaults.env"
        chmod 600 "$d/worker-defaults.env"
        if [[ -f "$GEN/attach-ca.crt" ]]; then
          cp "$GEN/attach-ca.crt" "$d/relay-ca.crt.new" && chmod 600 "$d/relay-ca.crt.new" && mv "$d/relay-ca.crt.new" "$d/relay-ca.crt"
        else
          rm -f "$d/relay-ca.crt"
        fi
      else
        rm -f "$d/worker-defaults.env" "$d/relay-ca.crt"
      fi
      if [[ -n "${SBX_API_CA_FILE:-}" ]]; then
        cp "$SBX_API_CA_FILE" "$d/api-ca.crt.new" && chmod 600 "$d/api-ca.crt.new" && mv "$d/api-ca.crt.new" "$d/api-ca.crt"
      else
        rm -f "$d/api-ca.crt"
      fi
    done
  )
  # With auto-install on, every host must get the new copy: a host that keeps its old one keeps
  # SBX_AGENT_INSTALL=0 and never installs (design §8.2 step 4).
  for id in $STORE_HOSTS; do
    where="host-agent.env and host-agent.token as /etc/sbx/host-agent.env and /etc/sbx/host-agent.token"
    [[ -z "$AUTO_INSTALL" ]] || where+=", worker-defaults.env and relay-ca.crt (if present) into /etc/sbx/host-agent/; a host that keeps its old copy keeps SBX_AGENT_INSTALL=0 and never installs; merge the new line into its /etc/sbx/host-agent.env"
    log "host-agent bundle: $GEN/host-agent/$id  (copy to host $id: $where; then run install-host.sh --host-agent <copy> --kernel PATH there (docs/operate/sandbox-service/template-hosts.md), which also re-installs it over a running agent; delete the copy)"
  done
}

# SBX_TEMPLATE_POLICY_FILE (#1133), the run's last step: the policy written through the control
# plane's own validated path, PUT /v1/policy as a compare-and-set (?expect=, the digest just read),
# as `mocactl sbx policy apply` writes it, with the installer bearer (SH_INSTALLER_TOKEN, from
# moca-mu1) instead of a login: the policy routes take it as a settings admin. The requests
# go over `kubectl exec` into a ready control-plane pod, to its own port (node's fetch, the image's
# runtime), so only this run's kubeconfig is needed: no Route, CA or identity provider. The bearer
# and the body travel on stdin (jq reads the bearer from its environment), never in argv or the log.
# POLICY_REQUEST reads one {token, method, path[, body]} and prints one {status, body}.
POLICY_REQUEST='let s = "";
process.stdin.on("data", (c) => (s += c));
process.stdin.on("end", async () => {
  const r = JSON.parse(s);
  const o = { method: r.method, headers: { authorization: "Bearer " + r.token } };
  if ("body" in r) {
    o.headers["content-type"] = "application/json";
    o.body = JSON.stringify(r.body);
  }
  let out;
  try {
    const port = process.env.SH_CONTROL_PLANE_PORT || "8080";
    const res = await fetch("http://127.0.0.1:" + port + r.path, o);
    out = { status: res.status, body: await res.text() };
  } catch (e) {
    out = { status: 0, body: JSON.stringify({ error: "unreachable", message: String(e && e.message) }) };
  }
  process.stdout.write(JSON.stringify(out) + "\n");
});'
# policy_call POD METHOD PATH [BODY_FILE]: one request; prints {status, body}. The bearer is $S_0.
policy_call() {
  {
    if [[ -n "${4:-}" ]]; then
      jq -nc --arg m "$2" --arg p "$3" --slurpfile b "$4" '{token: env.S_0, method: $m, path: $p, body: $b[0]}'
    else
      jq -nc --arg m "$2" --arg p "$3" '{token: env.S_0, method: $m, path: $p}'
    fi
  } | kc exec -i -n "$NS" "$1" -c control-plane -- node -e "$POLICY_REQUEST"
}
# policy_refusal RESPONSE: "<status> <code>: <message>" from a control-plane answer, for a message.
policy_refusal() {
  jq -r '"\(.status) " + ((.body | fromjson? // {}) | "\(.error // "no error code"): \(.message // "no message")")' <<<"$1"
}
# record_policy DIGEST: sbx-policy-applied, the digest this script wrote (or found equal to the
# file), who ran the run (the kubeconfig's user, `kubectl auth whoami`; unknown when the cluster does
# not answer it) and when, in UTC.
record_policy() {
  local who
  who="$(kc auth whoami -o jsonpath='{.status.userInfo.username}' 2>/dev/null)" || who=''
  [[ -n "$who" ]] || who=unknown
  apply_configmap sbx-policy-applied "SH_POLICY_DIGEST=$1" "SH_POLICY_APPLIED_BY=$who" \
    "SH_POLICY_APPLIED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
apply_policy() {
  [[ -n "$POLICY_ON" ]] || return 0
  local pod
  # A Ready pod that is not terminating: after the rollout, the one running this run's settings.
  pod="$(kc get pods -n "$NS" -l app=moca-control-plane -o json | jq -r '[.items[] |
      select(.metadata.deletionTimestamp == null and .status.phase == "Running" and
        any(.status.conditions[]?; .type == "Ready" and .status == "True"))][0].metadata.name // empty')"
  [[ -n "$pod" ]] ||
    die 'no ready moca-control-plane pod to write SBX_TEMPLATE_POLICY_FILE through: the policy is unchanged (everything else is applied); re-run once the control plane is ready'
  local dir
  dir="$(mktemp -d)"
  (
    trap 'rm -rf "$dir"' EXIT
    chmod 700 "$dir"
    S_0="$(json_value "$(secret_json moca-mu1)" SH_INSTALLER_TOKEN)"
    [[ -n "$S_0" ]] || die 'moca-mu1 holds no SH_INSTALLER_TOKEN: the policy is unchanged; re-run'
    export S_0
    local r st digest last why new record
    r="$(policy_call "$pod" GET /v1/policy)"
    st="$(jq -r .status <<<"$r")"
    [[ "$st" == 200 ]] ||
      die "GET /v1/policy answered $(policy_refusal "$r"): the policy is unchanged (everything else is applied). A 401 means the control plane does not take SH_INSTALLER_TOKEN on the policy routes: its image predates #1296"
    jq -e '.body | fromjson | (.digest | test("^sha256:[0-9a-f]{64}$")) and (.policy | type) == "object"' <<<"$r" >/dev/null ||
      die 'GET /v1/policy answered no policy and digest: the policy is unchanged'
    digest="$(jq -r '.body | fromjson | .digest' <<<"$r")"
    jq -S '.body | fromjson | .policy' <<<"$r" >"$dir/stored.json"
    printf '%s\n' "$POLICY_BODY" >"$dir/body.json"
    jq -S . "$dir/body.json" >"$dir/file.json"
    last="$(kc get configmap sbx-policy-applied -n "$NS" --ignore-not-found -o json | jq -r '.data.SH_POLICY_DIGEST // empty')"
    if cmp -s "$dir/stored.json" "$dir/file.json"; then
      log "template policy: no change (SBX_TEMPLATE_POLICY_FILE is the stored policy, $digest)"
      [[ "$last" == "$digest" ]] || record_policy "$digest"
      exit 0
    fi
    # What the file changes, by line of the key-sorted JSON (the stored policy first): diff's own
    # two header lines name temporary files, so they are dropped.
    log "template policy: SBX_TEMPLATE_POLICY_FILE changes the stored policy ($digest):"
    { diff -u "$dir/stored.json" "$dir/file.json" || true; } | tail -n +3 >&2
    # The control plane's own verdict on that write (POST /v1/policy/dry-run, #1206): the PUT's
    # checks in the PUT's order, the same refusal, nothing stored. A write it refuses is not tried.
    # A control plane before API 1.55.0 has no such route and answers 404: the diff is the preview.
    r="$(policy_call "$pod" POST "/v1/policy/dry-run?expect=$digest" "$dir/body.json")"
    st="$(jq -r .status <<<"$r")"
    case "$st" in
      200)
        log "template policy: the control plane's dry run admits the write (digest $(jq -r '.body | fromjson | .digest // "none"' <<<"$r"))"
        jq -r '.body | fromjson | .narrowed[]? | "  would be private: \(.template) build \(.buildId)"' <<<"$r" >&2
        ;;
      404) log 'template policy: this control plane has no dry run (before API 1.55.0); the diff above is the preview' ;;
      409) die "template policy not written: it changed between this run's read and its dry run ($(policy_refusal "$r")); re-run" ;;
      *) die "template policy not written: the control plane's dry run refuses it: $(policy_refusal "$r"). Fix SBX_TEMPLATE_POLICY_FILE and re-run (everything else is applied)" ;;
    esac
    # Never silently revert a recorded change: replace only the policy this script wrote last, or a
    # new store's default, unless the operator acknowledges it.
    if [[ "$last" != "$digest" && -z "$POLICY_FRESH_STORE" ]]; then
      if [[ -z "$last" ]]; then
        why='this script has not written a policy to this template store before, so the stored one may hold an admin'"'"'s changes'
      else
        why="the stored policy is not the one this script wrote last ($last): an admin changed it through the API since (a policy or quota write)"
      fi
      [[ "${SBX_ACK_POLICY:-}" == 1 ]] ||
        die "template policy not written: $why. The diff above is what the file would replace, per-subject quota overrides (quotaBySubject) included. Fold the stored changes into the file (mocactl sbx policy --json) and re-run, or re-run with SBX_ACK_POLICY=1 to make the file win (everything else is applied)"
      log "WARNING: SBX_ACK_POLICY=1: the file replaces a stored policy this script did not write last ($digest)"
    fi
    r="$(policy_call "$pod" PUT "/v1/policy?expect=$digest" "$dir/body.json")"
    st="$(jq -r .status <<<"$r")"
    case "$st" in
      200) ;;
      409) die "template policy not written: it changed between this run's read and its write ($(policy_refusal "$r")); re-run" ;;
      *) die "template policy not written: PUT /v1/policy answered $(policy_refusal "$r"). Fix SBX_TEMPLATE_POLICY_FILE and re-run (everything else is applied)" ;;
    esac
    new="$(jq -r '.body | fromjson | .digest // empty' <<<"$r")"
    record="$(jq -r '.body | fromjson | .record // empty' <<<"$r")"
    [[ "$new" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'PUT /v1/policy answered 200 with no digest: check the policy (mocactl sbx policy --verbose)'
    record_policy "$new"
    log "template policy written: digest $new (record $record), was $digest"
    jq -r '.body | fromjson | .narrowed[]? | "  now private: \(.template) build \(.buildId)"' <<<"$r" >&2
  )
}

main() {
  parse_args "$@"
  validate
  preflight
  check_combined_namespace
  ensure_redis_secret
  ensure_relay_secret
  ensure_worker_tokens
  remove_client_tokens
  ensure_signing_key
  ensure_egress_secrets
  ensure_store_secrets
  ensure_release_secret
  ensure_test_users
  route_cert moca-relay-tls "$SBX_ATTACH_HOST" "${SBX_ATTACH_TLS_CERT:-}" "${SBX_ATTACH_TLS_KEY:-}" "$GEN/attach-ca.crt"
  route_cert sbx-exec-tls "$SBX_EXEC_HOST" "${SBX_EXEC_TLS_CERT:-}" "${SBX_EXEC_TLS_KEY:-}" "$GEN/exec-ca.crt"
  # Combined: the supervisor's passthrough Route (Moca Pi turns) terminates TLS in its sidecar.
  [[ -z "$COMBINED" ]] || route_cert moca-supervisor-tls "$SBX_MOCA_HOST" "${SBX_MOCA_TLS_CERT:-}" "${SBX_MOCA_TLS_KEY:-}" "$GEN/moca-ca.crt"
  ensure_settings
  write_overlay
  apply_stack
  write_bundles
  apply_policy
  if [[ -n "$COMBINED" ]]; then
    log "combined control plane ready: api https://$SBX_API_HOST  moca https://$SBX_MOCA_HOST  attach https://$SBX_ATTACH_HOST:443  exec https://$SBX_EXEC_HOST:443"
  else
    log "SBX0 ready: api https://$SBX_API_HOST  attach https://$SBX_ATTACH_HOST:443  exec https://$SBX_EXEC_HOST:443"
  fi
}

main "$@"
