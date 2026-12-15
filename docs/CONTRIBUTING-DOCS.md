# Writing and maintaining Moca docs

Conventions for anything under `docs/`, the READMEs and `deploy/*/README*.md`. This file is not
published; the pages it governs are, at rossoctl.dev/moca/.

## Published and unpublished

Everything under `docs/` is published except `docs/specs/`, `docs/notes/`, `docs/plans/`,
`docs/archive/`, `docs/demos/`, `docs/adrs/`, `docs/project/` and this file. The site refuses to
publish the whole section if any published file matches `docs/.publish-denylist`; run
`make check-docs-publish` before pushing.

## Where things go

| Content                                        | Home                                                                                                                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The quickstarts                                | `docs/get-started/index.md` (the Get started page: the Moca Sandbox quickstart) and `docs/get-started/harness-quickstart.md`                                                     |
| Prerequisites                                  | `docs/prerequisites.md`, the single prerequisites page. Other pages link to its sections and list only what differs                                                              |
| Where a new user starts                        | `docs/get-started/index.md`, one page, as in Cortex Docs                                                                                                                         |
| How to install or run one deployment path      | A page in `docs/operate/` (`harness/<path>.md`, or under `sandbox-service/`); its `deploy/<path>/README.md` keeps a pointer and what applies to a checkout (local builds, tests) |
| One decision and its alternatives              | An ADR in `docs/adrs/` (immutable apart from the Status line and a Revisions section)                                                                                            |
| A design and its reasoning                     | A spec in `docs/specs/`, registered in `docs/specs/README.md`                                                                                                                    |
| Throwaway implementation checklist             | A plan; plans are local and gitignored (`docs/plans/README.md`)                                                                                                                  |
| Working notes, runbooks, measurement write-ups | `docs/notes/`                                                                                                                                                                    |

Do not put design reasoning in a how-to or install steps in a spec. Keep one audience per page: a
user how-to does not carry operator steps (put them in `docs/operate/`, or in a clearly marked "For
operators" section at the end), and no published page carries contributor build steps.

## What published pages do not contain

- **No links into unpublished folders.** A published page does not cite or link specs, ADRs, notes,
  plans, the archive, demos or `docs/project/`. State the fact the reader needs inline. Cite your
  sources in the PR description or in the design record instead.
- **No milestone or experiment IDs.** Not P1 to P6, MU1, MI1, track names, experiment numbers or ADR
  numbers as explanations. Say what the thing is ("the microVM tier", "the multi-user control
  plane") or leave it out.
- **Issue numbers only as known issues.** Link an open limitation a reader may hit as
  `Known issue: [#123](https://github.com/rossoctl/moca/issues/123)`. Do not use issue or PR
  numbers to explain behaviour or history.
- **No history or process.** No "what changed", "as of <date>" banners, changelogs in prose, or
  hedging about what the repository establishes. The API changelog is `docs/api/CHANGELOG.md`.
- **No first person, and no internal deployment or project names.**

## Maturity labels and banners

Every install path, guide and reference page states **Stable**, **Preview** or **Legacy** (meanings
in [Maturity and lifecycle](reference/maturity-and-lifecycle.md)), and the label must agree with
that page.

Use this banner verbatim, changing only the bracketed parts.

Preview:

```markdown
> **Preview.** <What this page describes> is implemented but not yet declared Stable; interfaces
> and limits may change. Known limits: <link to the limits section or issues>.
```

Do not state a support commitment the maturity page does not state.

## Page conventions

- **Lead with the purpose.** One or two sentences on what the page is for and who it is for.
- **Plain language.** Short sentences, second person, active voice.
- **Prerequisites first.** Link to the [prerequisites page](prerequisites.md) and list only what
  differs.
- **Verify and uninstall.** Every install page ends with a command whose output proves it works,
  and a teardown.
- **Tested-on stamp.** At most one line per page, `Tested on <environment>, <date>`, only for steps
  you ran. Mark anything you did not run as _(unverified)_ rather than leaving it out.
- **Command blocks.** One fenced block per step, `bash` language tag, copy-pasteable, no `$` prompt,
  secrets as obvious placeholders. Show expected output separately.
- **Environment variables.** Name the file each one lives in. Never document a secret as an env
  line when the deployment loads it as a credential.
- **One owner per fact.** Install steps for `mocactl` live in Use mocactl ("Install and run it");
  error codes and retry actions live in the client guide (`docs/api/client-guide.md`); exit codes
  and flags live in the command references. Other pages link to them.
- **Sidebar order.** Set `sidebar_position` in the front matter of every page; `_category_.json`
  sets a folder's place.
- **Generated blocks.** Never hand-edit text between `BEGIN GENERATED` and `END GENERATED` markers.
- **Contradictions.** When two pages disagree, read the code, fix every page, and record the
  evidence in the PR.

## Terminology

Use [the glossary](glossary.md) terms as defined: `session` (durable, owned, resumable), `turn`
(one exchange), and not `run`. Where a word names several things (worker, sandbox, lease, profile,
envelope), say which one.

**Product names.** The project is **Moca**, and its two products are **Moca Sandbox** and
**Moca Harness**, capitalized like that everywhere in prose, including mid-sentence. "The harness"
is fine for the agent loop generically. Packages are `@moca/*`. Do not change the spelling inside
code, commands, paths, variable names or quoted output. Historical documents (published ADRs and
specs) keep their original spelling; do not rewrite them, and do not treat them as precedent.

Legacy names (`serverless-harness`, `SH_*`, `KAGENTI_*`, `@sh/*`) appear only where a variable or
path still has that name, never in new prose.

## Diagrams

Diagrams share one visual language across rossoctl.dev: neutral cards, red for Moca components,
red-outlined groups with a small uppercase label, grey arrows. Draw them with the generator in
[`rossoctl/.github`](https://github.com/rossoctl/.github) (`scripts/diagrams/render.py`), which
writes a light and a dark SVG, and put both in `docs/assets/`. Show them as a pair, which both
GitHub and the site understand:

```markdown
![What the diagram shows, in one or two sentences](assets/name-light.svg#gh-light-mode-only)
![What the diagram shows, in one or two sentences](assets/name-dark.svg#gh-dark-mode-only)
```

Write the alt text so a reader who cannot see the image gets the same facts. Avoid Mermaid on
published pages: its automatic layout does not match the other diagrams.

## Links

- Use relative links to files that exist in this repository. Do not link into a parent monorepo.
- Interactive explainers in `docs/explainers/*.html` are linked with `pathname://` links.
- Moving a file: move it, leave a stub at the old path (front matter `unlisted: true`, a "Moved"
  heading and a link to the new place, as `docs/harness/quickstart.md` does), and fix inbound links
  in the same change. Before removing or renaming a heading, search the whole repository (not
  only `docs/`) for links to its anchor and for plain-text citations of it, such as
  `runbook.md §14` or `runbook.md, Turning auto-install off` in `deploy/` scripts, comments and
  messages. `make check-links` checks links, not plain-text citations.
- Run `make check-links` before pushing; CI runs the same check.

## Status vocabulary

Specs and ADRs use `Proposed`, `Accepted`, `Implemented`, `Superseded by <link>` or `Deprecated`.
When a design is replaced, mark the old one Superseded instead of deleting it.
