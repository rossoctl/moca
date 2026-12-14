---
sidebar_position: 0
---

# Concepts

These pages explain how Moca Harness works and why it is shaped that way. For terms, see the
[glossary](../../glossary.md); for settings, see the [configuration reference](../../reference/configuration.md).

| Page                                            | Question it answers                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| [Sessions and turns](sessions-and-turns.md)     | Where does a conversation live, and what survives a crash or a restart?        |
| [Brain and hands](brain-and-hands.md)           | What runs in the agent process, and what runs in a sandbox?                    |
| [Sandboxes and tiers](sandboxes-and-tiers.md)   | What isolation does a sandbox give, and how does a session find "its" sandbox? |
| [Session multiplexing](session-multiplexing.md) | How do many sessions share a few warm processes, and what happens at overload? |
| [Multi-user](multi-user.md)                     | Who can do what, and where do credentials live?                                |
| [Dispatch work](dispatch-archetypes.md)         | How does an orchestrator hand work to Moca: one task, a gated task, or many?   |
| [Context workflows](context-workflows.md)       | How do you give delegated tasks the files they need, and get results back?     |

Four ideas hold on every deployment: sessions are durable and resumable, the agent loop (brain) is
split from where tools run (hands), several users can share one deployment, and sandboxes are
disposable.
