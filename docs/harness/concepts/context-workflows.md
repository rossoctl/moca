---
sidebar_position: 7
---

# Context workflows

> **Preview.** Workloads and delegated tasks are implemented but not yet declared Stable; interfaces
> and limits may change. Known limits: [Runs](../how-to/workloads.md#runs).

Most delegated tasks need context: the files, repositories or data they work from. This page lists
the ways to give a Moca Harness task its context and to get the results back, and which of them work
today.

Context is held by a **workload**: a private environment for your delegated tasks, whose files live
in [Context Service](https://github.com/rossoctl/context-service)
([Context Service and workloads](../how-to/workloads.md)). A workload belongs to the user who
created it.

## What you can do today

| Workflow                       | How                                                                                                                                                                     | Where the tasks run             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Delegate one local task        | Pack a directory, create a workload from it, `mocactl spawn --workload ID`. The task sees the context read-only, or as its own writable copy (`--writable`)             | The operator's shared sandboxes |
| Fan out many local tasks       | The same workload, one `mocactl spawn` per task; follow them with `mocactl watch`                                                                                       | The operator's shared sandboxes |
| Keep a workspace between tasks | A workload with sandboxes of its own and a mounted volume (`--sandboxes N --mount writable`): what one run writes, the next sees. A task can clone repositories into it | The workload's own sandboxes    |
| Bring results back             | `mocactl get` writes each task's reply, patch and verdict to files                                                                                                      | n/a                             |
| Keep local context ready       | `contextctl` backs a local context up to Context Service continuously                                                                                                   | n/a                             |

The [`moca-delegate-task` skill](../how-to/delegate-from-coding-agent.md) does the first two for a
coding agent such as Claude Code or Codex. The commands are in
[Delegate with context](../how-to/use-mocactl.md#delegate-with-context).

**Shared sandboxes are not a boundary between users.** Tasks from different users can run on the
same shared sandbox, as the same Linux user, one after another, and read-only is enforced only by
file permissions. A workload with sandboxes of its own runs only its owner's tasks. Its operator has
to turn that on ([Own sandboxes](../how-to/workloads.md#own-sandboxes)).

## Not available yet

- **Sharing a workload or a Context** between users.
- **Reusing one Context in a new workload**, so the same data is not uploaded again. Each workload
  gets a Context of its own.
- **Handing work to a different agent harness.** Context Service already captures and restores an
  agent's native state (Claude Code, Codex, OpenCode and Pi) into the same kind of harness
  ([harness attachments](https://github.com/rossoctl/context-service/blob/main/docs/harness-attachments.md),
  [portability](https://github.com/rossoctl/context-service/blob/main/docs/context-portability.md)).
  Translating one harness's state into another's is not built, and Moca is not involved in it.
