---
sidebar_position: 7
title: Template policy and provenance
description: How a Moca Sandbox admin writes the template policy, trusts gate records, promotes templates to system-wide, reviews owners, and exports, verifies and redacts provenance records.
---

# Template policy and provenance

> **Preview.** The template store and its policy are implemented but not yet declared Stable;
> interfaces and limits may change. Known limits:
> [Limits operators must know](runbook.md#9-limits-operators-must-know).

On a deployment with a template store (`SBX_TEMPLATE_STORE=1`) and
[template hosts](template-hosts.md), users create their own templates with `POST /v1/templates`
(`mocactl sbx templates create`). The stored policy gates every create, and only an admin changes
it. Every change to a template or the policy is a provenance record. This page is the admin's
reference for both. To choose how to offer a template, start with
[Offer templates to every user](offer-templates.md).

## What the policy controls

The policy is `GET /v1/policy` (`mocactl sbx policy`). An admin changes it with `PUT /v1/policy`,
and each change is a `policy` record.

- **Profiles**, the gate a create names: `base` (no gate record), `benchmark` (a gate record an
  admin trusts in `trustedGateRecords`), and the self-attested `benchmark-self` (offline) and
  `general-self` (the KVM host's allowlisted egress), which trust a subject's own gate record for
  its own templates only. The policy is stored at its first read, so a newer image's default
  profiles do not reach a stored policy: add them with one `PUT /v1/policy`, the whole policy as
  read plus the change ([Writing the policy](#writing-the-policy)).
- **Images:** `allowedRegistries` (`<default>` is the KVM host's own `SBX_REGISTRY`) and, per
  registry, `allowedRepositories`. The default admits `<default>` and the popular public
  registries, Docker Hub (`docker.io`) among them ([the full list](offer-templates.md#what-an-admin-controls)).
  A stored policy keeps what an admin wrote. **Before you roll back to an image older than the
  repository allowlist, take `docker.io` out of `allowedRegistries`:** an older image ignores
  `allowedRepositories`, so it would admit every Docker Hub repository.
- **Quotas:** `quota`, and `quotaBySubject` for one subject's override. Quotas alone are simpler to
  set with `mocactl sbx templates quota`.
- **Maintenance:** `maintenance`, which refuses new sandboxes and activations while you restart
  ([Upgrading](runbook.md#2-upgrading)).
- **What clients see of it:** `mocactl sbx policy`, `mocactl sbx quota` and `mocactl sbx hosts`.
  They create, follow and activate their templates with `mocactl sbx templates`
  ([Make your own templates](../../sandbox/how-to/templates.md)).

## Writing the policy

A `PUT /v1/policy` stores the whole policy, quota overrides included, so send it as a
compare-and-set: `?expect=` the `digest` of the `GET /v1/policy` you built it from. If another
admin changed anything since (a quota too), nothing is written and the answer is
`409 policy_changed`. Read the policy again, redo your change on it, and write with the new digest.
A write without `expect` replaces whatever was set meanwhile.

`mocactl sbx policy apply` does the same from the CLI. Save `mocactl sbx policy --json` to a file,
edit its `policy`, and apply the file:

- **It prints what changes,** field by field, then the control plane's verdict on the write from its
  dry run (`POST /v1/policy/dry-run`, the same body and `?expect=`). The dry run makes the write's own
  checks, with no policy stored or changed and no audit entry. (On a deployment that has never stored
  a policy, the first read records the default policy, as `GET /v1/policy` does.)
- **The verdict** is either that the write would apply, with the digest the policy would be stored
  under and the builds a trust removal would make private, or that it would be refused, with the
  control plane's message, the same as the write's. A refusal exits 1 with no policy stored, even
  with `--yes`.
- **`--dry-run` stops after the verdict.** The write happens only with `--yes`, always with
  `?expect=` the file's digest, and it is checked again when it is made.
- **A control plane without the dry run** (API before 1.55.0) answers it `404`. `mocactl` then
  prints the field-by-field changes alone, with a note, and the write is checked only when it is
  made.

```bash
# With mocactl (logged in as an admin, `mocactl sbx login`):
mocactl sbx policy --json > policy.json   # then make the change in policy.json's "policy"
mocactl sbx policy apply --file policy.json --dry-run   # the changes and the control plane's verdict; no policy stored
mocactl sbx policy apply --file policy.json             # the same, then how to write it
mocactl sbx policy apply --file policy.json --yes       # the write; exit 1, nothing written, if refused or changed
```

For a change to one part, the targeted verbs do the same in one step. Each reads the policy,
changes one part, prints what changes and the control plane's dry run, then writes with `?expect=`
the digest it read. So a verb widens nothing `policy apply` could not, and a write never replaces a
change it did not see (`409 policy_changed`: nothing written, run it again). `--dry-run` stops after
the dry run. Each needs the same admin as the write it makes
([Which policy writes need an admin named in the settings](#which-policy-writes-need-an-admin-named-in-the-settings)).

```bash
mocactl sbx policy edit                                  # $VISUAL or $EDITOR, then applied with the digest read
mocactl sbx policy profile set team-small --file team-small.json   # add or replace one profile
mocactl sbx policy trust add sha256:<64 hex>             # trust a gate record
mocactl sbx policy trust remove sha256:<64 hex>          # the builds that would turn private; writes only with --yes
mocactl sbx policy registry add ghcr.io                  # or remove: its repository list goes with it
mocactl sbx policy repo add docker.io library/python     # or remove; the last entry stays
mocactl sbx policy default-profile benchmark             # what a create or build without --profile uses
mocactl sbx policy maintenance on                        # or off
```

- **Swapping a trusted gate record:** add the new record first, then remove the old one.
  `trust remove` is refused while a system-wide template depends on the record: demote it first.
- **A registry's first repository narrows it.** A registry with no `allowedRepositories` list allows
  every repository, so `repo add` on it allows only the listed ones from then on. `repo remove` keeps
  the last entry, since an empty list would open the registry again: use `registry remove` to close
  it, or `policy apply` to open it.
- **`default-profile` warns** when the profile requires no X rule (`base` requires none).
- **`edit` keeps your edit** when it writes nothing: the editor exited non-zero (vim's `:cq`
  cancels), the edit is not a policy, the write was refused, or the policy changed meanwhile (run
  `policy edit` again and redo the change). With `--dry-run` it names the file and the
  `mocactl sbx policy apply --file F --yes` that writes it.

```bash
# Or with curl. CP: the control plane's URL; HDR: a 0600 file with one line,
# "Authorization: Bearer <an admin's session token>" (never the token in argv).
curl -fsS -H @"$HDR" "$CP/v1/policy" > policy.json
digest="$(jq -r .digest policy.json)"
jq .policy policy.json > new-policy.json   # then make the change in new-policy.json
curl -sS -o put.json -w '%{http_code}\n' -X PUT -H @"$HDR" -H 'Content-Type: application/json' \
  --data @new-policy.json "$CP/v1/policy?expect=$digest"
# 200: put.json is the policy as set (its new digest, its record, any `narrowed` builds).
# 409 policy_changed: nothing written; put.json's `digest` is the policy's now. Read again, then write.
# Its dry run, first if you like: the same body and expect, the same refusals, no policy stored.
curl -sS -o dry.json -w '%{http_code}\n' -X POST -H @"$HDR" -H 'Content-Type: application/json' \
  --data @new-policy.json "$CP/v1/policy/dry-run?expect=$digest"
# 200: dry.json has the digest the PUT would store and any `narrowed` builds. 404: no dry run here.
```

**A profile's exact size.** A profile whose `requires` lists `X15` must set `envelope.exact` (the
size that rule checks), and `envelope.exact` must fit within the profile's maximums
(`exact.guestMb` at most `maxGuestMb`, `exact.vcpus` at most `maxVcpus`). A write that breaks either
is refused `400 invalid_request`, naming the profile (and, for `exact`, the field). A policy stored
before these checks with such a profile still loads, and quota writes on it keep working, but every
create on that profile is refused. The next policy write must fix that profile in the same body:
set `exact`, lower it or raise the maximums, or drop `X15` from `requires`. The rule ids are listed
in [the Template API](../../sandbox/reference/templates-api.md#policy-rule-ids).

## Which policy writes need an admin named in the settings

Any admin may narrow the policy and change quotas. A write that **widens** it is refused
`403 forbidden` for an admin whose role comes from an API grant (`mocactl sbx admin subjects grant`).
Only an admin named in `SBX_ADMIN_SUBJECTS` (`SH_ADMIN_SUBJECTS`) may make it. Widening is any of:

- adding a sha256 to `trustedGateRecords`, or a registry to `allowedRegistries`;
- adding a repository to a registry's `allowedRepositories`, or dropping an allowed registry's list
  (which opens the whole registry); registry keys that differ only in case count as one;
- adding a profile, or loosening one: a rule dropped from `requires`, `requireOfflineGate` turned
  off, `selfAttest` or `selfAttestEgress` turned on, an `envelope` bound raised, or its `exact` size
  changed or removed;
- moving `defaultProfile` to a profile that accepts more.

The check and the write are one locked step, so a write built from an older policy cannot restore
trust a settings admin removed meanwhile.

## Writing the policy at deploy time

A settings admin logs in through the identity provider, so while GitHub or the OIDC provider is
down, nobody can widen the policy through the API. `setup.sh` is the deploy-time channel for it, as
for every other setting: give it the policy as a file and re-run it with the cluster-admin
kubeconfig, with no login. It needs the template store (`SBX_TEMPLATE_STORE=1`).

```bash
mocactl sbx policy --json > policy.json   # or the policy you keep in your deployment repository
# ... make the change in policy.json's "policy" (a bare policy is taken too) ...
SBX_TEMPLATE_POLICY_FILE=policy.json deploy/sbx/setup.sh --env-file sbx.env
```

- **Before anything is applied,** the file is refused unless it is one JSON object with a `schema`
  string and a `profiles` object (the bare policy, or `mocactl sbx policy --json` output). Every
  other check is the control plane's, at the write.
- **At the end of the run,** `setup.sh` reads the stored policy and its digest and prints what the
  file changes, as a diff of the two (key-sorted JSON). A file equal to the stored policy writes
  nothing.
- **Otherwise it asks the control plane's dry run** (`POST /v1/policy/dry-run`, the PUT's checks
  with nothing stored) and prints its verdict with the diff: whether it admits the write, and any
  builds a trust removal would make private. A write the dry run refuses is not tried, and the run
  fails with its reason. A control plane before API 1.55.0 has no dry run: the run says so, and the
  diff is the preview.
- **Then it writes the file** with `PUT /v1/policy?expect=<the digest read>`, the validated
  compare-and-set an admin's write takes, and prints the new digest
  (`template policy written: digest sha256:…`) and any builds a trust removal made private. A
  refusal (`400` with the problems named, or `409 policy_changed` if something wrote in between)
  writes nothing and fails the run; everything else in the run is already applied.
- **The diff can include subject ids** from `quotaBySubject`. Don't paste the run's output into a
  public issue or chat.
- **The bearer.** The write authenticates with the installer token `SH_INSTALLER_TOKEN`, which
  `setup.sh` already keeps in the Secret `moca-mu1` and which the policy routes take as a settings
  admin, so it may widen ([Users, enrollment and roles](../../reference/users-and-roles.md#who-can-change-what)).
  `setup.sh` reads it from `moca-mu1` and presents it over `kubectl exec` to the control plane's
  own port, on stdin, never in a command line or the log, so no Route, CA or login is involved. The
  policy input adds no credential and rolls nothing.
- **Who wrote it.** The `policy` records of `setup.sh`'s writes name the subject `installer`, the
  same subject as enrollment automation's writes with that token. The ConfigMap
  `sbx-policy-applied` tells them apart: it holds the digest `setup.sh` wrote, who ran the run and
  when.
- **An admin's change is never replaced unseen.** `sbx-policy-applied` keeps the digest `setup.sh`
  wrote (`SH_POLICY_DIGEST`), who ran the run (`SH_POLICY_APPLIED_BY`, the kubeconfig's user from
  `kubectl auth whoami`, or `unknown`) and when (`SH_POLICY_APPLIED_AT`, UTC). If the stored policy
  is not that one (an admin wrote the policy or a quota through the API since), or `setup.sh` never
  wrote a policy to this store, the run prints the diff and refuses to write. Per-subject quota
  overrides (`quotaBySubject`) live in the policy, so the diff shows any the file would drop. Fold
  the stored changes into the file and re-run, or re-run with `SBX_ACK_POLICY=1` on the command
  line to make the file win. A new store (no `moca-sbx-templates` claim before the run) holds the
  image's default, which the file replaces with no acknowledgement.
- **Unset,** `setup.sh` makes no policy call and creates nothing for it.

## Trusting a gate record, and self-attested templates

Trust comes from who submitted a gate record or from an admin's list, never from what the record
says.

- **Deployment-wide trust** is the record's sha256 (`sha256:<64 hex>` of its exact bytes) in
  `trustedGateRecords`, which a settings admin adds with `PUT /v1/policy`. The `benchmark` profile
  accepts only such a record. Its builds read `attestation: deployment`, and the owner can make the
  template `deployment`-visible.
- **Self-attested** (the `benchmark-self` and `general-self` profiles, `selfAttest: true`). A
  record the policy does not trust still passes for the template's owner: the creator, or, when an
  admin adds a build to another subject's template, that template's owner. A declared template has
  no owner, so it takes no self-attested build. A self-attested template stays private:
  `deployment` visibility and a transfer are refused `409 self_attested` until an admin trusts the
  record.
- **Removing trust.** Removing a record from `trustedGateRecords` makes the templates it attested
  private again at the next read. The `PUT /v1/policy` answer and its `policy` record list them as
  `narrowed`. A system-wide template among them would stay system-wide while private, so demote it
  first ([below](#system-wide-templates-and-owner-review)).
- **One subject per self-attested record.** An admitted self-attested create claims the record for
  its owner. The claim holds while any build citing it is queued, building, probing, built,
  registered, rejected or retired; only a `failed` build (a cancel included) releases it. A create
  made while the record was trusted, and a refused create, claim nothing. Another subject's create
  with a claimed record is refused (rule `X1.self.scope`). The lookup and the write run as one
  step per sha256, so two subjects sending the same record at once cannot both claim it.
- **A self-attested record must show commits refused** (rule `X12.self`: `agent_can_commit: "no"`
  and `git_identity: "none"`), whatever the spec says. The spec may set `egress: true` only on a
  profile with `selfAttestEgress` (rule `X1.self.egress`).
- **`skip_git_identity_check` needs a gate record under every profile**, `base` included. A skip
  that no gate record backs, or whose record does not show commits refused, is
  `422 policy_refused` (rule `X12`). Send such a gate record, or drop the skip.

## System-wide templates and owner review

Any admin may promote a store template to system-wide (`mocactl sbx templates promote ID`,
`--demote` to undo). Its builds, later ones included, are then charged to nobody's memory
allowance, and a new build of it is not refused `403 templates_not_enabled`. The rules and what
users see are in [System-wide templates](offer-templates.md#system-wide-templates). In short: only
a deployment-visible, deployment-attested template can be promoted (`409 not_shareable`
otherwise); a promoted one cannot be made private until it is demoted (`409 system_wide`); and
before you remove a gate record from `trustedGateRecords`, demote the promoted templates it
attests, or the policy write is refused `409 system_wide`. Each change is a `promote` record and a
`template_promoted` or `template_demoted` audit line.

**Review who owns what before you turn on auto-install.** `mocactl sbx templates owners` (admins;
`GET /v1/template-owners`) prints one line per owner, with what each needs and has
([its output](offer-templates.md#system-wide-templates)). What it counts:

- **The allowance needed** counts each personal template's default build, and also every build of
  their personal templates charged now (leased, running or busy, a superseded one included), each
  worker once. An allowance written at it never starts out exceeded.
- **`(unset)`** reads as 0 once auto-install is on (`SBX_TEMPLATE_AUTO_INSTALL=1`; the order is in
  [the upgrade notes](upgrade-notes.md#turning-on-template-auto-install)).
- Declared templates are not listed.

Promote what everyone uses, then enable the rest with `mocactl sbx templates owners --enable`. For
each listed owner who needs memory, has no override, and whose allowance now does not cover what
they need, it writes an override at the allowance needed, with the default's other counters. It
prints `old -> new` for each:

```text
github:9: the default -> templates 100, builds queued 10, active 8, memoryMib 4224 (policy sha256:…, record sha256:…)
```

- **What it skips.** An owner who needs nothing (`nothing to enable`), and one with an override
  already (`has an override; not changed`), even an override that sets no `memoryMib`. It compares
  with the allowance they have now, so an owner whose allowance (the default's, say) already covers
  what they need is skipped (`allowance 8192 MiB (default) covers it; not changed`): a larger
  default is never lowered to an override.
- **Concurrent admins.** Each write is a compare-and-set on "no override". An override another
  admin wrote meanwhile is left as they wrote it and reported
  (`changed by someone else since the read; not written`); the others go on, and the command then
  exits 1.
- **Failures.** Any other failed write is reported the same way
  (`github:9: not written (forbidden: admins only)`; in `--json`,
  `{owner, result: "failed", error: <code>}`), and the others go on too.

## Provenance records: export, verify and redact

Every template change is a provenance record in the template store (`SH_PROVENANCE_DIR`; on
`deploy/sbx`, the PVC `moca-sbx-templates`, mounted at `/var/lib/moca/templates` in the
`control-plane` container of the `moca-control-plane` Deployment). Nothing is signed. Each record is
canonical JSON named by its sha256, and names the digest of the record before it, so an edit to a
stored record breaks the chain. Keep a copy of the heads elsewhere: that is what proves an export
complete.

**The store** is append-only:

- `records/<hex>.json`: one file per record, its canonical bytes; the file's sha256 is its name.
- `heads/<hex>.json`: per stream, `{stream, head, count}`; `<hex>` is the sha256 of the stream's
  name. A stream is `policy`, `members` or `template/<id>`.
- `blobs/<hex>`: the documents records cite by sha256, byte for byte (gate records, template
  records, snapshot manifests).

**After a crash.** A record is written before its stream's head moves, so a crash leaves an orphan
record, never a head naming a missing one. At its first read after a restart, the control plane
rolls each head forward over such a record and drops the leftover `heads/*.tmp`, so the crash loses
nothing; it logs `provenance <stream>: rolled its head forward over N record(s)`. It does **not**
pick a side: a fork already on disk (an orphan at a seq the chain also holds) or two records
claiming one place are left untouched and logged as `N record(s) no chain reaches` or
`N records claim seq M`. Run
`python3 deploy/sbx/template-onboarding/verify-provenance.py --store <SH_PROVENANCE_DIR>` on a copy
to see both digests before you decide anything.

**A record** (`moca-provenance-record/1`) is `{schema, stream, seq, kind, prev, at, subject, body}`:
`prev` is the previous record's digest (null at `seq` 1), `at` is UTC in whole seconds, and
`subject` is who wrote it: a subject, `policy` (an automatic decision), `host:<id>` or `janitor`.

| Kind                         | Written when                                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `policy`                     | an admin's `PUT /v1/policy` or `PUT /v1/quota/…`; the default policy, at its first use                                                    |
| `create`, `gate`             | an admitted create or new build (`gate` when it sends a gate record)                                                                      |
| `check`                      | the policy check of a create, and of a build at registration (a refused create on a new or another subject's id writes none)              |
| `build`                      | a host's `built` or `failed` report; a cancel                                                                                             |
| `activate`, `deactivate`     | a lease taken or released; a host's `attached` or `refused` report (`activate`) and `detached` report (`deactivate`)                      |
| `tag`, `visibility`, `owner` | a tag moved or removed, a visibility or description change, a transfer                                                                    |
| `promote`                    | an admin's promotion to system-wide or demotion (`{from, to}`)                                                                            |
| `retire`, `reject`           | a retire or a reject; a host's removal of a retired build (`retire` by `host:<id>`); a rebuild superseding a build (`retire` by `policy`) |
| `sandbox`                    | a sandbox's create and end (deleted, or expired by the janitor); its egress events arriving after the end                                 |
| `member`, `role`             | enrollment and admin-role changes, on the `members` stream                                                                                |
| `host`                       | an admin's narrowing of a host's limits set, changed or cleared (`{host, limits, before}`), on the `hosts` stream                         |

The kind `use` is defined, but nothing writes it yet. A host's worker reports share the
`activate` and `deactivate` kinds with clients' calls, with subject `host:<id>` and the report in
`body.event`: to count a client's activations or releases, filter on the subject.

### Export

There is no export route. Export by hand, from a copy of the store:

1. Copy `heads/`, then `records/` and `blobs/`, off the volume into an empty directory, say
   `store-copy/` (for example with `kubectl cp` from the control-plane pod). Copy the heads first,
   so every head names a record the copy holds.
2. If a gate record that a `gate` record cites is missing from `blobs/`, add it there as
   `blobs/<sha256 hex>`. The export leaves out a blob the store does not hold, and the verifier then
   fails.
3. From a checkout at the control plane's version, with its dependencies installed, export every
   stream the copy has a head for, with the control plane's own `ProvenanceStore.export`:

   ```bash
   cat > /tmp/export-provenance.mts <<'TS'
   import { readdirSync, readFileSync } from 'node:fs';
   import { join } from 'node:path';
   const dir = process.argv[2];
   const { ProvenanceStore } = await import(join(process.cwd(), 'src/provenance.ts'));
   const streams = readdirSync(join(dir, 'heads')).map(
     (f) => JSON.parse(readFileSync(join(dir, 'heads', f), 'utf8')).stream,
   );
   process.stdout.write(JSON.stringify(await new ProvenanceStore({ dir }).export(streams)));
   TS
   cd packages/control-plane
   npx tsx /tmp/export-provenance.mts /abs/path/to/store-copy > EXPORT.json
   ```

   The result is one `moca-provenance-export/1` document: the streams, the policy stream they cite,
   and every gate record their `gate` records cite.

### Verify

Verify anywhere with Python 3; no Moca, cluster or network is needed:

```bash
python3 deploy/sbx/template-onboarding/verify-provenance.py EXPORT.json \
  --head 'template/<id>=sha256:<the head you kept>'
```

It checks every record's digest, every stream's `seq` and `prev` chain up to its head and count,
every blob against its sha256, and that each `check` cites a policy record and each `gate` a blob of
the export. An export can only prove itself consistent. `--head STREAM=sha256:…` (repeatable)
compares a stream's head with one kept elsewhere, which catches an export that dropped its latest
records. `--egress <sandbox id>=<file>` checks a saved egress log against the sandbox's record
([Egress records](guest-egress.md#egress-records)). It exits 0 when verified, 1 when a check failed
(each is printed), and 2 on a usage error or an unreadable file.

### Redact

Redact only data that must not be kept: it rewrites the chain, and the redaction itself is logged.
Stop the control plane first (one process owns the store), and run the script against the store's
directory (`STORE_DIR`, the volume's root). Without `--apply` it prints what it would change, as
counts only, and changes nothing. Patterns are never printed.

```bash
# One template's stream (template/<id>) and its catalog entry:
python3 deploy/sbx/template-onboarding/redact-provenance.py STORE_DIR TEMPLATE_ID \
  --pattern 'REGEX' [--pattern 'REGEX' ...] [--apply]

# The catalog only: every catalog entry (catalog/*.json), no provenance record touched:
python3 deploy/sbx/template-onboarding/redact-provenance.py STORE_DIR --catalog-only \
  --pattern 'REGEX' [--pattern 'REGEX' ...] [--apply]
```

- **The stream form** replaces each match in a record's string values (never its keys) with
  `<redacted>`, rewrites that record and every later record of the stream (each names the one
  before), moves the stream's head, and redacts the template's catalog entry the same way.
- **`--catalog-only` takes no template id.** It redacts every catalog entry and no record: for text
  that reached only the catalog, such as a build's stored log, which no record copies.
- **With `--apply`,** both append a line to `STORE_DIR/redactions.log`, never the matched text: the
  stream form names the stream, its old and new head and how many records it rewrote;
  `--catalog-only` says how many entries it redacted.
- **An export taken before a redaction no longer verifies against the new head,** by design. Keep
  the new head in place of the old one.
