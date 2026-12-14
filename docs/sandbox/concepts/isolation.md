---
sidebar_position: 1
---

# Isolation and data handling

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](limits.md).

This page explains why running the agent's commands in Moca Sandbox is safer than running them
on your laptop, and what you should keep out of it.

## What the sandbox protects

- **Nothing the agent starts keeps running.** Each command runs in its own VM, and no process
  survives the command (unless you choose a [lease mode](../how-to/lease-mode.md)).
- **The VM has no network device.** A template without egress reaches nothing. A template with
  egress reaches only the hosts your operator allows, through a proxy on the host
  ([Reach the network](../how-to/work-with-a-sandbox.md#reach-the-network)). Nothing can be
  downloaded from, or sent to, anywhere else.
- **The VM holds no secrets.** It has no credentials, no tokens, and none of your laptop's files
  except the ones you pushed. When you store a token for a service, the proxy adds it to requests
  on the way out, and the sandbox sees only a placeholder
  ([Use credentials](../how-to/egress-credentials.md)).
- **Your files change only when you say so.** The agent's work comes back as a patch, and
  `pull --apply` never writes files that could run commands on your laptop
  ([Files a pull never writes](../how-to/push-and-pull.md#files-a-pull-never-writes)).

## What you should keep out

Your code sits on a KVM host that other users' sandboxes may also run on. **Push no secrets.**
`sbx up` and `push` leave out common secret files by default (`.env*`, `*.pem`, `*.key`, `id_*`),
but they cannot recognize every secret. Keep credentials, tokens and customer data out of the
repositories you push.

**See also.** [Sandbox authentication and exec flow](pathname://../../explainers/sandbox-auth-and-exec.html): a step-through diagram of how a token is issued and one command reaches a fresh microVM.
