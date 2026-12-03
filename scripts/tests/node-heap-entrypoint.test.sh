#!/usr/bin/env bash
set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/node-heap-entrypoint.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
pass() { echo "ok - $*"; }

# Mock node binary that prints NODE_OPTIONS and its argv
cat >"$TMP/node" <<'MOCK'
#!/bin/sh
printf 'NODE_OPTIONS=%s\n' "${NODE_OPTIONS:-}"
printf 'ARGS=%s\n' "$*"
MOCK
chmod +x "$TMP/node"

# Case 1: 512Mi container limit -> 384MB heap ceiling (75%)
out="$(CONTAINER_MEMORY_LIMIT_MI=512 sh "$SCRIPT" "$TMP/node" --import tsx src/main.ts)"
[[ "$out" == $'NODE_OPTIONS=--max-old-space-size=384\nARGS=--import tsx src/main.ts' ]] ||
  fail "512Mi limit did not compute 384MB heap: $out"
pass "512Mi limit sets --max-old-space-size=384"

# Case 2: 2048Mi overlay limit -> 1536MB heap ceiling (75%)
out="$(CONTAINER_MEMORY_LIMIT_MI=2048 sh "$SCRIPT" "$TMP/node" src/main.ts)"
[[ "$out" == $'NODE_OPTIONS=--max-old-space-size=1536\nARGS=src/main.ts' ]] ||
  fail "2048Mi limit did not compute 1536MB heap: $out"
pass "2048Mi limit scales --max-old-space-size=1536"

# Case 3: Preserves existing NODE_OPTIONS flags while appending heap size
out="$(CONTAINER_MEMORY_LIMIT_MI=512 NODE_OPTIONS="--enable-source-maps" sh "$SCRIPT" "$TMP/node" src/main.ts)"
[[ "$out" == $'NODE_OPTIONS=--enable-source-maps --max-old-space-size=384\nARGS=src/main.ts' ]] ||
  fail "existing NODE_OPTIONS was not preserved: $out"
pass "preserves other NODE_OPTIONS flags"

# Case 4: Respects explicit operator --max-old-space-size override
out="$(CONTAINER_MEMORY_LIMIT_MI=512 NODE_OPTIONS="--max-old-space-size=1024" sh "$SCRIPT" "$TMP/node" src/main.ts)"
[[ "$out" == $'NODE_OPTIONS=--max-old-space-size=1024\nARGS=src/main.ts' ]] ||
  fail "explicit --max-old-space-size was overwritten: $out"
pass "respects explicit --max-old-space-size override"

# Case 5: Unset or non-numeric limit leaves NODE_OPTIONS untouched
out="$(sh "$SCRIPT" "$TMP/node" src/main.ts)"
[[ "$out" == $'NODE_OPTIONS=\nARGS=src/main.ts' ]] ||
  fail "unset limit modified NODE_OPTIONS: $out"
out="$(CONTAINER_MEMORY_LIMIT_MI=invalid sh "$SCRIPT" "$TMP/node" src/main.ts)"
[[ "$out" == $'NODE_OPTIONS=\nARGS=src/main.ts' ]] ||
  fail "non-numeric limit modified NODE_OPTIONS: $out"
pass "unset or non-numeric limit is a no-op"
