---
sidebar_position: 6
title: Hardening checklist
description: A checklist to harden a Moca Sandbox deployment, in the cluster and on its KVM hosts.
---

# Hardening checklist

Use this checklist to harden a Moca Sandbox deployment (`deploy/sbx`, [Install Moca Sandbox](install.md)).
It is drawn from the [security model](../../reference/security-model.md); read that page for the
reasons.

## Access

- [ ] **Keep `SBX_ALLOWED_SUBJECTS` and `SBX_ADMIN_SUBJECTS` short.** Moca Sandbox admits only
      enrolled users, and an empty `SBX_ADMIN_SUBJECTS` means no admins. An admin may list, read
      and delete every sandbox, and with a template store enroll users and grant the admin role
      ([Adding or removing a user](runbook.md#4-adding-or-removing-a-user)).
- [ ] **Remember that removal is not immediate.** A removed user's sandbox token stays valid for up
      to `SBX_TOKEN_TTL_MINUTES` plus 30 s. Lower the lifetime if you need faster removal.
- [ ] **Check API admin grants in access reviews.** With a template store, admins can grant the
      admin role through the API, and `setup.sh` cannot remove those grants. Read
      `GET /v1/subjects` and the `members` provenance stream. For a temporary admin, prefer a grant
      with `--until`.
- [ ] **Leave test users off** (`SBX_TEST_USERS`) on any deployment real users reach. They are for
      dev and test only.

## The cluster side

- [ ] **Give Moca Sandbox a namespace of its own.** Its default-deny and relay NetworkPolicies cut
      off anything else running there, and `setup.sh` refuses a `moca-mu1` Secret it did not
      create.
- [ ] **Supply real certificates for the three Routes** (`SBX_{API,ATTACH,EXEC}_TLS_{CERT,KEY}`).
      Without them the attach and exec Routes use self-signed certificates and the API Route the
      router's default. The API Route is edge TLS, and OpenShift keeps its key in the Route spec, so
      give the `view` role in the namespace only to operators.
- [ ] **Restrict who can read Secrets in the namespace.** `moca-mu1` holds the signing key and the
      janitor and installer tokens; `sbx-egress` holds the credential KEK; other Secrets hold the
      relay's tokens.
- [ ] **Do not expose Redis or the relay's control listener.** Only the three Routes are meant to
      be reached from outside the namespace. Add no Route, Service or NetworkPolicy that opens Redis
      or the release listener (port 9445) to anything else.
- [ ] **Pin images by digest.** Set `SBX_IMAGE` to `<repo>@sha256:<digest>`. `SBX_REDIS_IMAGE` is
      always a digest. Images are not signed.
- [ ] **Back up the credential KEK ring before anything else** (with egress credentials on). Losing
      `SH_CREDENTIAL_KEK` makes every stored credential unreadable
      ([Rotating the credential KEK](runbook.md#rotating-the-credential-kek)).
- [ ] **Back up the template store and the stored credentials' volumes** before an uninstall or a
      risky change. `kubectl delete -k` deletes them
      ([Uninstalling](runbook.md#12-uninstalling)).
- [ ] **Consider encryption at rest for Secrets.** Moca does not configure it.

## The machine you run setup.sh from

- [ ] **Protect `deploy/sbx/.generated/`.** It holds the worker and janitor bundles, with their
      tokens. Keep it on the machine you run `setup.sh` from, and delete each bundle copy from a
      host after its install.

## The KVM hosts

- [ ] **Keep the guest egress allowlist short.** A guest reaches only the hosts in
      `MOCA_EGRESS_ALLOW` (`/etc/sbx/moca-egress.env`) through `moca-egress`. Do not use
      `MOCA_EGRESS_ALLOW=*` on a host that runs anything else: it lets a sandbox reach every service
      on the KVM host. `MOCA_EGRESS_ALLOW=public` opens the internet but still refuses private and
      host addresses ([Guest egress](guest-egress.md#guest-egress)).
- [ ] **Treat each KVM host as holding every workspace on it.** The worker runs as root, so root on
      the host reads every sandbox's files. Use hosts dedicated to Moca Sandbox.
- [ ] **Leave template auto-install off unless you need it** (`SBX_TEMPLATE_AUTO_INSTALL`). On, the
      host agent installs workers as root with tokens it obtains from the control plane
      ([Worker tokens](../../reference/security-model.md#worker-tokens)).

## Reporting a problem

Report vulnerabilities privately; see [`SECURITY.md`](../../../SECURITY.md).
