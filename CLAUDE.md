# moca

## Overview

Cloud-native runtime for AI agent sessions. Wraps the Pi AI framework with a P6
process-manager supervisor (warm worker pool, L4 socket hand-off), Redis-backed session
persistence, remote sandbox execution over a gRPC relay (container and per-`Exec` microVM
tiers), and budget-aware compaction checkpoints. The legacy Knative/KEDA deployment was
removed in November 2026 (ADR-0041).

## Repository Structure

```
moca/
├── harness/              # Core harness runtime (@moca/harness)
├── packages/
│   ├── k8s-sandbox/      # Sandbox transports over the gRPC relay (@moca/k8s-sandbox; old name)
│   ├── server/           # HTTP server + P6 worker entrypoints (@moca/server)
│   ├── session-backend/  # Redis session storage (@moca/session-backend)
│   ├── sandbox-relay/    # gRPC relay from the control plane to remote-worker sandboxes
│   │                     # (@moca/sandbox-relay)
│   ├── supervisor/       # P6 VM process manager / socket-handoff supervisor (@moca/supervisor)
│   ├── control-plane/    # Multi-user control plane, credential issuance (@moca/control-plane)
│   ├── config-bundle/    # Promoted config bundle loading (@moca/config-bundle)
│   ├── ibac-stub/        # IBAC stub (@moca/ibac-stub)
│   └── mocactl/          # moca terminal client for the control plane (@moca/mocactl)
├── remote-worker/        # Go module: container + microVM sandbox workers, vmpoolctl
├── deploy/
│   ├── k8s/              # P6 on Kubernetes/OpenShift (first-class, ADR-0037)
│   ├── vm/               # P6 single-VM systemd deployment
│   ├── microvm/          # P4 Firecracker microVM deployment
│   ├── compose/          # Docker Compose trial of the P6 runtime (no root, five minutes)
│   └── claude/           # Claude Code workflow-promotion tooling (the /promote command)
├── scripts/              # install-mocactl.sh: the one-line mocactl installer (curl | sh)
├── pi-fork/              # Git submodule: Pi AI framework (must be built)
└── Dockerfile            # Container image (node:24-alpine)
```

## Key Commands

| Task                | Command                                 |
| ------------------- | --------------------------------------- |
| Install deps        | `pnpm install`                          |
| Build pi-fork types | `cd pi-fork && npm ci && npm run build` |
| Lint                | `make lint`                             |
| Format              | `make fmt`                              |
| Test (all)          | `make test`                             |
| Typecheck           | `make typecheck`                        |
| Pre-commit install  | `pre-commit install`                    |

## Development Setup

```bash
# Clone with submodules
git clone --recurse-submodules https://github.com/rossoctl/moca.git
cd moca

# Build pi-fork (required for type declarations)
cd pi-fork && npm ci && npm run build && cd ..

# Install workspace deps
pnpm install

# Install pre-commit hooks
pre-commit install
```

## Code Style

- TypeScript (strict mode), Node.js 22.12+
- pnpm 9+ workspace monorepo
- Prettier for formatting (see .prettierrc)
- Shellcheck for shell scripts in deploy/
- Pre-commit hooks enforce lint on commit
- DCO sign-off required: `git commit -s`

## Testing

- vitest 5.x for all test suites
- Redis required for session-backend and `@moca/server` workload tests
- Live smoke tests gated by env vars (M3_LIVE_SMOKE, etc.)

### Tests and time

Tests wait on events, not the clock: a clock-bound test passes on a laptop and fails on a loaded
CI runner.

- **Block on the event that ends the wait**: a promise the fake resolves, a socket's `close`, a
  channel the fake closes. No sleep, `vi.waitFor`, `expect.poll`, `Eventually` or hand-rolled
  poll. Where nothing announces the change, use the shared waits: `until`/`nextTurn` from
  `@moca/test-utils` (mocactl keeps its own, per ADR-0036) or Go's `internal/testwait`. `until`
  needs real `setImmediate`: fake only what the code uses (`vi.useFakeTimers({ toFake: [...] })`).
- **A hang is the failure.** No timer beside the wait: vitest's `testTimeout` and go test's
  `-timeout` end a hung test.
- **Assert outcomes, not durations.** To show a call does not wait for X, hold X until it returns.
- **Choose a timer's value by what the test needs it to do:**
  - _Never fire_ (it is not under test): an hour, and under 24 days, since Node fires a delay
    above `2 ** 31 - 1` ms at once.
  - _Have fired by the first check_ (its expiry is under test): 0 or a deadline already past, not
    a short delay, which can still be pending when checked.
  - _Fire at a chosen moment or more than once_ (a backoff, heartbeat or interval): fake or inject
    it and advance it from the test, with vitest's fake timers or a seam such as sandbox-relay's
    `RelayTimers` or `cmd/sbx`'s `now` and `sleep`; in Go, inject the clock or tick channel.
- **Mutation-check each fix**: put the bug back and see the test fail.

The `check-test-timing` hook (pre-commit and CI; not the `*_kvm_test.go` gates) flags a duration
where it is written: timer calls, timeout/wait/deadline settings, timer-named options (`renewMs`,
`minIdleMs`) and numeric `_MS` env values. It does not see a duration passed through a variable, so
a passing hook is not proof. Elapsed time in a log is fine, as is a timeout in a matcher's expected
value (in Go, an argument of `reflect.DeepEqual`). A line that needs real time carries
`// timing: <reason>`. `--self-check` tests the checker.

## Context Budget

Redirect long command output to files — never pollute conversation context:

```bash
export LOG_DIR=/tmp/kagenti/tdd/moca
mkdir -p $LOG_DIR
command > $LOG_DIR/name.log 2>&1; echo "EXIT:$?"
```

## DCO Sign-Off

All commits require sign-off:

```bash
git commit -s -m "feat: description"
```

## Commit Attribution

Use `Assisted-By` (not `Co-Authored-By`) for AI attribution:

    Assisted-By: Claude (Anthropic AI) <noreply@anthropic.com>

Never add `Co-authored-by`, `Made-with`, or similar trailers that GitHub parses as
co-authorship. A `commit-msg` hook in `scripts/hooks/commit-msg` enforces this
automatically (it rewrites AI co-author trailers to `Assisted-By`); the standard
`pre-commit install` sets it up via `default_install_hook_types` in
`.pre-commit-config.yaml`.

## PR Description Attribution

In PR descriptions, summaries, and any PR metadata, acknowledge AI assistance with a
single `Assisted-By: Claude Code` line — never `Generated with Claude Code`,
`Created with Claude Code`, or the 🤖 footer line. The work is the developer's;
Claude Code assists. The same rule applies to auto-generated changelogs and release
notes. A CI check (`.github/workflows/pr-attribution.yml`) rejects PR bodies that
contain the prohibited footers.
