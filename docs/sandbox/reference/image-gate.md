---
sidebar_position: 3
---

# The image gate and its rules

> **Preview.** Self-serve templates and their gating rules are implemented but not yet declared
> Stable; interfaces and limits may change. Known limits: [Limits](../concepts/limits.md).

A template on a **gated profile** (`general-self`, `benchmark-self` or `benchmark`) needs a **gate
record**: a file that says its image's environment works, sent with the create. This page says when
you need one, who makes it, what the gate checks, and what to change when a gate or a create refuses
your image. The step-by-step path for a `base` template, which needs no record, is
[Make a template from a container image](../how-to/template-from-image.md).

The normative rule text, with each rule's evidence and the tool that enforces it, is
[the gating rules](../../../deploy/sbx/template-onboarding/governance/GATING-RULES.md). The full input
contract and a worked sample are in
[the template onboarding guide, §4b.5](../../../deploy/sbx/template-onboarding/GUIDE.md#4b5-path-b-your-own-gate-record-general-self-benchmark-self).

## When you need a gate record

The profile you name in the create decides. With the default policy:

| Profile          | Gate record                                                           | Who makes it                                                      | Network                                    | Size                                                |
| ---------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------- |
| `base`           | none                                                                  | nobody                                                            | the KVM host's allowlisted egress, or none | up to 16384 MiB, 8 vCPUs, workspace 16384 MiB       |
| `general-self`   | yours, passed; its floor may have needed the network                  | you, with the general gate, `gate-image.py`                       | the KVM host's allowlisted egress, or none | exactly 4096 MiB and 2 vCPUs, workspace to 8192 MiB |
| `benchmark-self` | yours, passed, its floor checked offline                              | you, with the general gate, `gate-image.py`                       | none (`egress: false`)                     | exactly 4096 MiB and 2 vCPUs, workspace to 8192 MiB |
| `benchmark`      | one whose sha256 an admin listed in the policy's `trustedGateRecords` | an image builder's gate, or any gate whose record an admin trusts | none (`egress: false`)                     | exactly 4096 MiB and 2 vCPUs, workspace to 8192 MiB |

A deployment's stored policy may change these: `mocactl sbx policy` shows each profile's envelope,
egress, gate record and rules. The exact size of the gated profiles is rule `X15`; the workspace
limit is rule `envelope`.

On `general-self` and `benchmark-self` your own record is **self-attested**: it counts for your own
templates only, which stay private (making one `deployment`-visible answers `409 self_attested`)
until an admin adds the record's sha256 to `trustedGateRecords`.

## Make a record: `gate-image.py`

The general gate is one Python file,
[`deploy/sbx/template-onboarding/gate-image.py`](../../../deploy/sbx/template-onboarding/gate-image.py).
It needs Python 3's standard library and podman (or `--engine docker`), and nothing else of Moca's.
Describe your image in a contract (schema `moca-gate-input/1`), then run it:

```bash
python3 deploy/sbx/template-onboarding/gate-image.py contract.json --out gate.json \
    --template-id my-app --spec-out spec.json
```

```json
{
  "schema": "moca-gate-input/1",
  "image": "registry.example.com/me/my-app@sha256:<64 hex>",
  "workdir": "/app",
  "test_cmd": "python3 -m pytest -q tests",
  "floor": { "rc": 0 },
  "probe": { "cmd": "python3 -m pytest -q tests/smoke", "public": true }
}
```

`workdir` is your work tree in the image, `test_cmd` your own test command, and `floor` what its run
must meet (`{"rc": N}`, `{"passed_at_least": N}`, or both). The optional fields are `absent_sha256`,
`probe`, `tools`, `network_needed` and `workspace_mb`; the guide's
[§4b.5.2](../../../deploy/sbx/template-onboarding/GUIDE.md#2-the-input-contract-moca-gate-input1)
describes each.

The gate pulls the image by digest (`linux/amd64`) and runs it in an emulation of Moca's microVM
guest: a read-only root, no network, root, 2 CPUs and 4096 MiB, a `/workspace` of the template's
drive size seeded from `workdir`, your image's own `/var` made writable, and a clean environment
(`env -i` with the guest's `PATH`, `HOME=/tmp/home` and `TERM` only). It runs your test command once,
unmodified, and never judges a fix: a gate tests the environment, not an answer.

It writes the record whether or not the gate passed, and exits 0 only on a pass. On a pass,
`--template-id` also writes a spec for the create: sized 4096 MiB and 2 vCPUs, naming the record
(`source_record_digest`), refusing commits (`skip_git_identity_check: true`), and with
`egress: true` only for a `network_needed` contract. Send both unchanged:

```bash
mocactl sbx templates create --spec spec.json --profile general-self --gate-record gate.json
```

The record's sha256 is its identity, so send `gate.json` byte for byte.

## What the gate checks

Each check below must pass for the record to say `gate.passed: true`, which every gated profile
needs (`X1`). The rule ids are the gating rules' own; a gate run prints its reasons in prose,
without them (see [How a refusal shows up](#how-a-refusal-shows-up)).

| Check                       | Rule                            | It fails when                                                                                                                                                          | What to change                                                                                                                                                                                            |
| --------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `localhost` in `/etc/hosts` | `X9`                            | the image's own `/etc/hosts` is not exactly the two-line localhost file (compared by sha256). A microVM guest boots with no runtime-written file                       | `COPY` the two-line `hosts` file of [the how-to's §3](../how-to/template-from-image.md#3-make-the-image-moca-ready) into `/etc/hosts`                                                                     |
| tools                       | `M3`                            | a tool the guest agent needs (`bash ls cat base64 file`) or one your contract's `tools` lists (default `bash git python3 rg`) is not on the guest's `PATH`             | install it in the image, or list fewer `tools`                                                                                                                                                            |
| no credentials              | `X7`                            | a variable whose name looks like a credential (`KEY`, `TOKEN`, `SECRET`, `PASSW`, `CREDENTIAL`, `AUTH`) is in the guest's environment                                  | an image can't cause this: the guest never receives the image's `ENV`. The gate checks the guest's environment only, not the image's `ENV` and not files in the image                                     |
| commits refused             | `X5`, then `X12` and `X12.self` | git has an identity in the guest, git in the work tree would commit, or the seeded work tree, when it is a git repository, is not clean (`git status` prints anything) | remove the git identity from the image (`/etc/gitconfig`, the work tree's `.git/config`); commit or drop changes in the work tree before you build the image                                              |
| the floor                   | `X4`, and `X1.offline`          | the test command's exit code or its passed count (pytest's, sympy's or unittest's summary) misses `floor`, or the run times out (2400 s)                               | fix the environment, or state a floor you have measured; with `network_needed` the floor is recorded, not enforced (`general-self` only)                                                                  |
| absent files                | `X6`                            | with `absent_sha256`: a file in the image has one of those sha256s, or nothing was scanned                                                                             | remove those files (a task's tests or solution) from the image                                                                                                                                            |
| the probe                   | `X14`                           | with `probe`: it did not run, or timed out (900 s)                                                                                                                     | give a probe that runs on a fresh seed. That the probe is shareable (`X13`) is the contract's part: a probe without `"public": true` is refused before the gate runs (exit 2), and nothing else checks it |
| the emulation               | `X8`                            | the guest ran as other than root, its root file system was writable, or the image's `/var` did not arrive whole                                                        | usually the gate's own fault; if your image has no root user (no `passwd` entry for uid 0) or an unusual `/var` the engine can't copy, check those                                                        |

Notes on three of them:

- **The floor and the network (`X1.offline`).** The gate always runs with no network. A contract with
  `"network_needed": true` says the test command can't pass offline: the gate still checks everything
  else, records whether the offline run met the floor (`gate.floor_met_offline`), and writes
  `gate.floor_checked_offline: false`. `general-self` accepts such a record; `benchmark` and
  `benchmark-self` refuse it (`X1.offline`).
- **The probe (`X14`).** With a `probe`, the spec the gate writes says `probe_status: emulation`,
  with an expectation built from what the probe printed. Without one it says `unmeasured`, which a
  create refuses (`M9`, and `X14` on a gated profile): give the contract a probe.
- **The size (`X15`).** The gate runs at 2 CPUs and 4096 MiB, so the gated profiles' templates are
  exactly that size. A larger `/workspace` is gated at its own size: give the contract's
  `workspace_mb` (256-65536), and keep it within the profile's 8192 MiB.

A general-gate record does not cover `X2` and `X3` (a base image's own record, a reproducible
recipe): the general gate builds nothing. Those are an image builder's rules, for `benchmark`.

## The create-time rules for a gated create

The control plane checks the create, its record and its spec together. A refusal is
`422 policy_refused`, whose `rule` names the first rule the create failed. The rules a gated create
adds, each with the profiles it applies to (the `self` rules apply to a self-attested record only,
one whose sha256 the policy does not trust):

| Rule             | Profiles                                                                                                                                             | Refused when                                                                                                                                   | What to change                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `X10`            | all three; any profile whose spec names `source_record_digest`                                                                                       | the spec has no `source_record_digest`, or it is not the image's digest                                                                        | use the spec `gate-image.py` wrote, or set `source_record_digest` to the digest in `image`                                  |
| `X10.record`     | any profile whose spec names `source_record_digest`                                                                                                  | the spec names a gate record, and none was sent                                                                                                | send it: `--gate-record gate.json`                                                                                          |
| `X1`             | all three; any profile when a record is sent or named                                                                                                | no record was sent, or its `gate.passed` is not `true`                                                                                         | fix what the gate run printed, gate again, and send the new record                                                          |
| `X1.trusted`     | all three                                                                                                                                            | `benchmark`: the record's sha256 is not in `trustedGateRecords`. A self-attested profile: the record was not sent with the create by its owner | `benchmark`: ask an admin to trust the record, or use `benchmark-self`. Self-attested: send the record with your own create |
| `X1.image`       | all three; any profile when a record is sent or named                                                                                                | the record's `image.digest` is not the create's image digest                                                                                   | gate the image you create from, or create from the image you gated                                                          |
| `X1.offline`     | `benchmark`, `benchmark-self`; on any other profile when a record is sent or named, unless it sets `requireOfflineGate: false` (`general-self` does) | the record's floor was not checked offline (a `network_needed` contract); with no record sent, it passes                                       | make the test command pass offline and gate again without `network_needed`, or use `general-self`                           |
| `X11`            | `benchmark`, `benchmark-self`                                                                                                                        | `spec.egress` is not `false`                                                                                                                   | set `"egress": false`, or use `general-self`                                                                                |
| `X1.self.scope`  | `general-self`, `benchmark-self`                                                                                                                     | another subject already self-attested this record                                                                                              | gate the image yourself: a self-attested record counts for its first submitter only                                         |
| `X12.self`       | `general-self`, `benchmark-self`                                                                                                                     | the record does not show commits refused (`agent_can_commit` `no`, `git_identity` `none`), whatever the spec says                              | remove the git identity from the image and gate again                                                                       |
| `X1.self.egress` | `benchmark-self`: a self-attested profile without `selfAttestEgress` (`general-self` sets it)                                                        | `spec.egress` is `true` on a profile that allows no egress for a self-attested record                                                          | set `"egress": false`, or use `general-self`                                                                                |
| `X12`            | every profile, `base` too                                                                                                                            | `skip_git_identity_check: true`, and no record shows commits refused                                                                           | send a gate record that shows commits refused, or, on `base`, drop the field                                                |
| `X14`            | all three                                                                                                                                            | `spec.probe_status` is not `vm` or `emulation`                                                                                                 | give the contract a `probe`, so the spec the gate writes says `emulation`                                                   |
| `X15`            | all three                                                                                                                                            | the spec's guest is not exactly 4096 MiB and 2 vCPUs (the profile's `envelope.exact`)                                                          | `"guest_ram_mb": 4096, "vcpus": 2`, as the spec `gate-image.py` wrote                                                       |

The rules every profile shares (`M1`, `M7.*`, `M9`, `envelope`, `registry` and the rest) are in the
[Template API's rule table](templates-api.md#policy-rule-ids). `gate.json` refuses a record that is
not a JSON object.

## How a refusal shows up

- **The gate refuses the image.** `gate-image.py` prints `GATE FAIL: gate.json sha256:<64 hex>`,
  then one line per reason, in prose, with no rule id, and exits 1. It still writes the record, with
  `gate.passed: false` and the reasons in `problems`, and it writes no spec. A create that sends that
  record is refused `422 policy_refused` with `rule: X1`. Fix the image and gate again: a record is
  never edited.
- **The gate can't run.** A malformed contract (a missing or unknown field, an image not pinned by
  digest, a probe without `"public": true`) and a usage error exit 2, with the reasons on stderr.
  An image that can't be pulled, a pulled digest that is not the contract's, or a seed that fails
  exits 1 with its reason. Other engine or internal errors (a failing engine call, an uncaught
  timeout with a traceback) also exit 1. None of these writes a record. One edge: an error while
  writing the spec after a passing record is written exits 1, with the record and no spec.
- **The create is refused.** `422 policy_refused` with `rule` naming the first failed rule (the
  table above) and a message saying what it needs. Nothing is created. A dry run
  (`mocactl sbx templates create --dry-run`) runs the checks that need only your inputs first;
  whether a record is trusted only the server decides.
- **The build fails later.** A create the policy admits can still fail on the KVM host, at its probe
  in a real microVM (`probe_failed`): see
  [the how-to's §8](../how-to/template-from-image.md#8-when-a-create-is-refused).

## For operators

The input contract in full, the record's fields and its exact bytes, a worked sample and the trust
step are in
[the template onboarding guide, §4b.5](../../../deploy/sbx/template-onboarding/GUIDE.md#4b5-path-b-your-own-gate-record-general-self-benchmark-self).
Each rule's normative text, evidence and enforcing tool are in
[the gating rules](../../../deploy/sbx/template-onboarding/governance/GATING-RULES.md); trusting a
record and the profiles are in
[Offer templates to every user](../../operate/sandbox-service/offer-templates.md).
