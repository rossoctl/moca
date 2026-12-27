#!/usr/bin/env bash
# Tests for deploy/sbx/migrate-workspaces.sh (host failover plan 5, D12) on a temp tree: a rename on
# one mount moves each key's directory and state file and nothing else, with mtimes kept; across
# mounts (EXDEV: mv shimmed to copy, as mv does across filesystems) a verified copy, the source
# removed only after the verify, and a mismatch leaving the source; a run killed after its copy
# resumes without copying again; --back returns exactly the listed keys, from any step a forward run
# stopped at; a closed gate and the budget stop the run (exit 75) before the next key; no room for a
# copy and a key on both sides are refused before anything moves. Runs the script with $BASH, so the
# bash 3.2 suite tests it on 3.2.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
S="$SRC/deploy/sbx/migrate-workspaces.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }
LINUX=''; [[ "$(uname -s)" != Linux ]] || LINUX=1
mt() { if [[ -n "$LINUX" ]]; then stat -c %Y "$1"; else stat -f %m "$1"; fi; }
ino() { if [[ -n "$LINUX" ]]; then stat -c %i "$1"; else stat -f %i "$1"; fi; }
sha() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1; }

# The shims, on PATH only where a case asks (XPATH): mv copies and removes, as mv does across
# filesystems (a new inode: the probe reads EXDEV), and with MOCK_MV_KILL it kills its caller (the
# script) at the rename of a verified copy into place; cp logs each call to $TMP/cp.log, drops GNU's
# --sparse=always for a BSD cp, and after its copy: MOCK_CP_CORRUPT appends a byte to every file it
# copied, MOCK_CP_CORRUPT_JSON to a state file only, MOCK_CP_TOUCH sets an old mtime, MOCK_CP_CHMOD
# another mode, MOCK_CP_FLIP changes an image's first byte (same size and mtime), MOCK_CP_KILL kills
# its caller, MOCK_CP_FAIL fails it; MOCK_CP_FAIL_CLOSE closes the gate and fails instead
# (a cut under the copy). df reports MOCK_DF_AVAIL KiB free when it is set, none while the path
# MOCK_DF_NONE_IF exists (a partial copy holding the room) ($TMP/dfbin has df alone).
mkdir -p "$TMP/xbin"
REAL_CP="$(command -v cp)"
cat >"$TMP/xbin/mv" <<MOCK
#!/usr/bin/env bash
ops=(); for a in "\$@"; do [[ "\$a" == -- || "\$a" == -* ]] || ops+=("\$a"); done
src="\${ops[0]}" dst="\${ops[1]}"
if [[ -n "\${MOCK_MV_KILL:-}" && "\${src##*/}" == .migrating-* ]]; then kill -9 "\$PPID"; exit 1; fi
"$REAL_CP" -Rp "\$src" "\$dst" && rm -rf "\$src"
MOCK
cat >"$TMP/xbin/cp" <<MOCK
#!/usr/bin/env bash
printf 'cp %s\n' "\$*" >>"$TMP/cp.log"
args=(); for a in "\$@"; do [[ "\$a" == --sparse=always ]] && ! "$REAL_CP" --version >/dev/null 2>&1 && continue; args+=("\$a"); done
dst="\${args[\${#args[@]}-1]}"
if [[ -n "\${MOCK_CP_FAIL_CLOSE:-}" && "\$1" == -a ]]; then rm -f "$TMP/gate/ok"; exit 1; fi
"$REAL_CP" "\${args[@]}" || exit
if [[ -n "\${MOCK_CP_CORRUPT:-}" ]]; then find "\$dst" -type f -exec sh -c 'printf x >>"\$1"' sh {} \\;; fi
if [[ -n "\${MOCK_CP_CORRUPT_JSON:-}" && "\$dst" == *.json ]]; then printf x >>"\$dst"; fi
if [[ -n "\${MOCK_CP_TOUCH:-}" ]]; then find "\$dst" -type f -exec touch -t 200001010000 {} +; fi
if [[ -n "\${MOCK_CP_CHMOD:-}" ]]; then find "\$dst" -type f -exec chmod 0640 {} +; fi
if [[ -n "\${MOCK_CP_FLIP:-}" ]]; then
  find "\$dst" -type f -name workspace.img | while IFS= read -r f; do "$REAL_CP" -p "\$f" "\$f.ref"; printf X | dd of="\$f" bs=1 count=1 conv=notrunc 2>/dev/null; touch -r "\$f.ref" "\$f"; rm -f "\$f.ref"; done
fi
if [[ -n "\${MOCK_CP_FAIL:-}" && "\$1" == -a ]]; then exit 1; fi
if [[ -n "\${MOCK_CP_KILL:-}" && "\$1" == -a ]]; then kill -9 "\$PPID"; exit 1; fi
MOCK
cat >"$TMP/xbin/df" <<MOCK
#!/usr/bin/env bash
[[ -n "\${MOCK_DF_AVAIL:-}" ]] || exec "$(command -v df)" "\$@"
a="\$MOCK_DF_AVAIL"; [[ -z "\${MOCK_DF_NONE_IF:-}" || ! -e "\$MOCK_DF_NONE_IF" ]] || a=0
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\nfake 100000000 1 %s 1%% /\n' "\$a"
MOCK
chmod +x "$TMP/xbin/"*
XPATH="$TMP/xbin:$PATH"
mkdir -p "$TMP/dfbin"; cp "$TMP/xbin/df" "$TMP/dfbin/df"

G="$TMP/gate" OLD="$TMP/old/w_old" NEW="$TMP/shared/workspaces/w_new"
mkdir -p "$G"
# seed: three workspaces in the old root (an image with data, one with an open lease state, one with
# an old mtime), the root's own markers, a tombstone, non-key names, and a plain file named as a key.
seed() {
  rm -rf "$TMP/old" "$TMP/shared" "$TMP/j"*; : >"$TMP/cp.log"
  mkdir -p "$OLD/.lease-state" "$NEW/.lease-state" "$TMP/jd"
  local k
  for k in sbx-aaaa sbx-bbbb sbx-cccc; do
    mkdir "$OLD/$k"; printf 'data of %s\n' "$k" >"$OLD/$k/workspace.img"; mkdir "$OLD/$k/sub"; printf 'x\n' >"$OLD/$k/sub/f"
  done
  printf '{"mode":"lease","epoch":1,"known":true,"open":{"vm_id":"v1"}}\n' >"$OLD/.lease-state/sbx-bbbb.json"
  printf '{"mode":"exec","epoch":2,"known":true}\n' >"$OLD/.lease-state/sbx-dddd.json" # a state file whose workspace is gone
  touch -t 202612010000 "$OLD/sbx-cccc/workspace.img" "$OLD/sbx-cccc/sub/f" "$OLD/sbx-cccc/sub" "$OLD/sbx-cccc"
  printf 'boot\n' >"$OLD/.lease-state/.boot"; mkdir "$OLD/.reclaiming-sbx-old" "$OLD/_probe" "$OLD/.probe-host-1"
  printf 'not a workspace\n' >"$OLD/sbx-file"
  touch "$G/ok"
}
run() { rc=0; SBX_SHARED_STATE="$G" "$BASH" "$S" "$@" >"$TMP/out" 2>&1 || rc=$?; }
xrun() { rc=0; PATH="$XPATH" SBX_SHARED_STATE="$G" "$BASH" "$S" "$@" >"$TMP/out" 2>&1 || rc=$?; }
last() { awk -v k="$2" '$1 == k { p = $2 } END { print p }' "$1"; }
same() { # same KEY ROOT: KEY in ROOT has the seeded content
  [[ "$(cat "$2/$1/workspace.img")" == "data of $1" && "$(cat "$2/$1/sub/f")" == x ]]
}

# 1. --list: each key directory and each key's state file; never the markers, a tombstone, a
#    non-key name or a plain file.
seed
run --list "$OLD"
[[ "$rc" == 0 && "$(tr '\n' ' ' <"$TMP/out")" == 'sbx-aaaa sbx-bbbb sbx-cccc sbx-dddd ' ]] || fail "--list: rc $rc, $(cat "$TMP/out")"
pass '--list names each key directory and key state file, never a marker, tombstone, non-key name or plain file'

# 2. On one mount: renamed, the inode and mtimes kept; the state files moved with their keys; the
#    markers, tombstone and non-key names stay.
seed
I="$(ino "$OLD/sbx-cccc")" M="$(mt "$OLD/sbx-cccc/workspace.img")" MD="$(mt "$OLD/sbx-cccc")"
run --journal "$TMP/jd/j1" "$OLD" "$NEW"
[[ "$rc" == 0 ]] || fail "the rename run: rc $rc"
for k in sbx-aaaa sbx-bbbb sbx-cccc; do
  same "$k" "$NEW" && [[ ! -e "$OLD/$k" ]] || fail "$k was not renamed into the new root"
  [[ "$(last "$TMP/jd/j1" "$k")" == renamed ]] || fail "the journal of $k: $(cat "$TMP/jd/j1")"
done
[[ "$(ino "$NEW/sbx-cccc")" == "$I" && "$(mt "$NEW/sbx-cccc/workspace.img")" == "$M" && "$(mt "$NEW/sbx-cccc")" == "$MD" ]] ||
  fail 'a rename did not keep the inode and mtimes'
[[ -f "$NEW/.lease-state/sbx-bbbb.json" && -f "$NEW/.lease-state/sbx-dddd.json" && ! -e "$OLD/.lease-state/sbx-bbbb.json" ]] || fail 'the state files did not move'
[[ -f "$OLD/.lease-state/.boot" && -d "$OLD/.reclaiming-sbx-old" && -d "$OLD/_probe" && -d "$OLD/.probe-host-1" && -f "$OLD/sbx-file" ]] ||
  fail 'a marker, tombstone, non-key name or plain file moved'
[[ ! -e "$NEW/.lease-state/.boot" && ! -e "$NEW/sbx-file" ]] || fail 'a non-key reached the new root'
! grep -q "^cp -a" "$TMP/cp.log" || fail "a rename copied"
! compgen -G "$OLD/.migrate-probe-*" >/dev/null && ! compgen -G "$NEW/.migrate-probe-*" >/dev/null || fail 'the probe directory was left'
grep -q '"migrate":"renamed","key":"sbx-aaaa"' "$TMP/out" || fail 'no line per renamed key'
# Run again: nothing to do, rc 0, no line.
run --journal "$TMP/jd/j1" "$OLD" "$NEW"
[[ "$rc" == 0 && ! -s "$TMP/out" ]] || fail "a second run did something: rc $rc"
pass 'on one mount each key and its state file are renamed (inode and mtimes kept), the root markers, tombstones and non-keys stay, journaled renamed'

# 3. --back returns exactly the listed keys; a key the new worker made itself stays.
mkdir -p "$NEW/sbx-zzzz"
run --back --journal "$TMP/jd/j1" "$OLD" "$NEW" sbx-aaaa sbx-bbbb
[[ "$rc" == 0 ]] || fail "--back: rc $rc"
same sbx-aaaa "$OLD" && same sbx-bbbb "$OLD" && [[ -f "$OLD/.lease-state/sbx-bbbb.json" && ! -e "$NEW/sbx-aaaa" ]] || fail '--back did not return the listed keys'
same sbx-cccc "$NEW" && [[ -d "$NEW/sbx-zzzz" && -f "$NEW/.lease-state/sbx-dddd.json" && ! -e "$OLD/sbx-zzzz" ]] || fail '--back moved a key it was not given'
[[ "$(last "$TMP/jd/j1" sbx-aaaa)" == back-renamed ]] || fail "the --back journal: $(cat "$TMP/jd/j1")"
# With a journal of its own (an undo, after the forward journal is gone): the files decide.
run --back --journal "$TMP/jd/j3" "$OLD" "$NEW" sbx-cccc
[[ "$rc" == 0 ]] && same sbx-cccc "$OLD" || fail "--back with a fresh journal: rc $rc"
run --back --journal "$TMP/jd/j1" "$OLD" "$NEW"
[[ "$rc" == 2 ]] || fail "--back with no keys was not a usage error: rc $rc"
pass '--back returns exactly the listed keys (with the journal, or a fresh one), never a key the new worker made'

# 4. Across mounts (EXDEV): copied to .migrating-<key>, verified, renamed into place, the source
#    removed; the content, mtimes and state files kept.
seed
M="$(mt "$OLD/sbx-cccc/workspace.img")" MD="$(mt "$OLD/sbx-cccc")"
xrun --journal "$TMP/jd/j2" "$OLD" "$NEW"
[[ "$rc" == 0 ]] || fail "the copy run: rc $rc"
for k in sbx-aaaa sbx-bbbb sbx-cccc; do
  same "$k" "$NEW" && [[ ! -e "$OLD/$k" && ! -e "$NEW/.migrating-$k" ]] || fail "$k was not copied into place, or its source is left"
  [[ "$(last "$TMP/jd/j2" "$k")" == moved ]] || fail "the journal of $k: $(cat "$TMP/jd/j2")"
done
grep -q "^cp -a.* -- $OLD/sbx-aaaa $NEW/.migrating-sbx-aaaa\$" "$TMP/cp.log" || fail "not copied to .migrating-: $(cat "$TMP/cp.log")"
[[ "$(mt "$NEW/sbx-cccc/workspace.img")" == "$M" && "$(mt "$NEW/sbx-cccc")" == "$MD" ]] || fail 'the copy did not keep the mtimes'
[[ "$(cat "$NEW/.lease-state/sbx-bbbb.json")" == *'"open":{"vm_id":"v1"}'* && ! -e "$OLD/.lease-state/sbx-bbbb.json" ]] || fail 'the state file was not copied'
! compgen -G "$NEW/.lease-state/.migrating-*" >/dev/null || fail 'a state file copy was left'
[[ -f "$OLD/.lease-state/.boot" ]] || fail 'the root marker moved'
grep -q '"migrate":"moved","key":"sbx-aaaa"' "$TMP/out" || fail 'no line per copied key'
# And back across mounts.
xrun --back --journal "$TMP/jd/j2" "$OLD" "$NEW" sbx-aaaa sbx-bbbb
[[ "$rc" == 0 ]] && same sbx-aaaa "$OLD" && same sbx-bbbb "$OLD" && [[ ! -e "$NEW/sbx-aaaa" && "$(last "$TMP/jd/j2" sbx-aaaa)" == back-moved ]] ||
  fail "--back across mounts: rc $rc"
pass 'across mounts each key is copied to .migrating-, verified, renamed into place and only then removed from the source (mtimes kept), and back'

# 5. A copy that does not match its source: removed, the source kept whole, exit 1 verify.
seed
MOCK_CP_CORRUPT=1 xrun --journal "$TMP/jd/j4" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 1 ]] && grep -q 'migrate-workspaces.sh: verify: ' "$TMP/out" || fail "a mismatch: rc $rc"
same sbx-aaaa "$OLD" || fail 'a mismatch did not leave the source whole'
[[ ! -e "$NEW/sbx-aaaa" && ! -e "$NEW/.migrating-sbx-aaaa" ]] || fail 'a mismatched copy was left'
[[ "$(last "$TMP/jd/j4" sbx-aaaa)" == copying ]] || fail "the journal after a mismatch: $(cat "$TMP/jd/j4")"
# The next run copies again, and this time it matches.
xrun --journal "$TMP/jd/j4" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 ]] && same sbx-aaaa "$NEW" && [[ ! -e "$OLD/sbx-aaaa" ]] || fail "the copy after a mismatch: rc $rc"
pass 'a copy that does not match is removed and fails verify, the source kept; the next run copies again'

# 6. Killed after the copy (the journal at copied): the re-run places it and removes the source,
#    with no second copy. Then a forward run killed at copied, rolled back by --back: whole in the old root.
seed
MOCK_MV_KILL=1 xrun --journal "$TMP/jd/j5" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 137 ]] || fail "the killed run: rc $rc"
[[ "$(last "$TMP/jd/j5" sbx-aaaa)" == copied && -d "$NEW/.migrating-sbx-aaaa" ]] && same sbx-aaaa "$OLD" || fail "killed at copied: $(cat "$TMP/jd/j5")"
n="$(grep -c "^cp -a" "$TMP/cp.log")"
xrun --journal "$TMP/jd/j5" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 ]] && same sbx-aaaa "$NEW" && [[ ! -e "$OLD/sbx-aaaa" && ! -e "$NEW/.migrating-sbx-aaaa" ]] || fail "the resumed run: rc $rc"
[[ "$(grep -c "^cp -a" "$TMP/cp.log")" == "$n" ]] || fail 'the resumed run copied again'
MOCK_MV_KILL=1 xrun --journal "$TMP/jd/j5" "$OLD" "$NEW" sbx-bbbb
[[ "$rc" == 137 ]] || fail "the second killed run: rc $rc"
xrun --back --journal "$TMP/jd/j5" "$OLD" "$NEW" sbx-bbbb
[[ "$rc" == 0 ]] && same sbx-bbbb "$OLD" && [[ -f "$OLD/.lease-state/sbx-bbbb.json" && ! -e "$NEW/.migrating-sbx-bbbb" && ! -e "$NEW/sbx-bbbb" ]] ||
  fail "--back after a run killed at copied: rc $rc"
pass 'a run killed after its verified copy resumes without copying again; --back after it leaves the key whole in the old root'

# 7. --back from the other steps a forward run can stop at: copying (the source whole, the copy
#    garbage) and removing (the copy whole and in place, the source partly gone).
seed
mkdir "$NEW/.migrating-sbx-aaaa"; printf 'part' >"$NEW/.migrating-sbx-aaaa/workspace.img"
printf 'sbx-aaaa copying\n' >"$TMP/jd/j6"
xrun --back --journal "$TMP/jd/j6" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 ]] && same sbx-aaaa "$OLD" && [[ ! -e "$NEW/.migrating-sbx-aaaa" && ! -e "$NEW/sbx-aaaa" ]] || fail "--back at copying: rc $rc"
"$REAL_CP" -Rp "$OLD/sbx-bbbb" "$NEW/sbx-bbbb"; rm -f "$OLD/sbx-bbbb/workspace.img"
printf 'sbx-bbbb copying\nsbx-bbbb copied\nsbx-bbbb removing\n' >>"$TMP/jd/j6"
xrun --back --journal "$TMP/jd/j6" "$OLD" "$NEW" sbx-bbbb
[[ "$rc" == 0 ]] && same sbx-bbbb "$OLD" && [[ ! -e "$NEW/sbx-bbbb" ]] || fail "--back at removing (the copy is the whole one): rc $rc"
# A key on both sides with nothing in the journal is a conflict: refused, nothing touched.
mkdir -p "$NEW/sbx-cccc"
run --journal "$TMP/jd/j7" "$OLD" "$NEW" sbx-cccc
[[ "$rc" == 1 ]] && grep -q 'migrate-workspaces.sh: conflict: ' "$TMP/out" && same sbx-cccc "$OLD" || fail "a key on both sides: rc $rc"
pass '--back from copying keeps the source and drops the copy, from removing takes the whole copy back; a key on both sides with no journal is a conflict'

# 8. A closed gate: exit 75 before the first key, nothing moved; it resumes once the gate opens. And
#    a gate that closes mid-run stops it before the next key.
seed
rm -f "$G/ok"
run --journal "$TMP/jd/j8" "$OLD" "$NEW"
[[ "$rc" == 75 ]] && grep -q "migrate-workspaces.sh: resume: the shared root's gate is closed" "$TMP/out" || fail "a closed gate: rc $rc"
same sbx-aaaa "$OLD" && [[ -z "$(ls "$NEW")" && ! -s "$TMP/jd/j8" ]] || fail 'a closed gate moved something'
touch "$G/ok"
# mv removes the gate as it renames the first key: the run stops before the second.
cat >"$TMP/gbin-mv" <<MOCK
#!/usr/bin/env bash
[[ "\${@: -2:1}" != */.migrate-probe-* ]] && rm -f "$G/ok"
exec "$(command -v mv)" "\$@"
MOCK
mkdir -p "$TMP/gbin"; mv "$TMP/gbin-mv" "$TMP/gbin/mv"; chmod +x "$TMP/gbin/mv"
rc=0; PATH="$TMP/gbin:$PATH" SBX_SHARED_STATE="$G" "$BASH" "$S" --journal "$TMP/jd/j8" "$OLD" "$NEW" >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 75 ]] && same sbx-aaaa "$NEW" && same sbx-bbbb "$OLD" && same sbx-cccc "$OLD" || fail "a gate closed mid-run: rc $rc"
touch "$G/ok"
run --journal "$TMP/jd/j8" "$OLD" "$NEW"
[[ "$rc" == 0 ]] && same sbx-bbbb "$NEW" && same sbx-cccc "$NEW" || fail "the run after the gate opened: rc $rc"
pass 'a closed gate stops the run before the next key (exit 75, nothing moved), and the next run resumes'

# 9. The budget: 0 does one key a run (exit 75 with keys left), and the runs together move them all.
seed
for r in 1 2 3; do
  run --budget 0 --journal "$TMP/jd/j9" "$OLD" "$NEW"
  [[ "$rc" == 75 ]] && grep -q 'the budget of 0 s is spent' "$TMP/out" || fail "budget run $r: rc $rc"
  [[ "$(grep -c '"migrate"' "$TMP/out")" == 1 ]] || fail "budget run $r moved $(grep -c '"migrate"' "$TMP/out") keys"
done
run --budget 0 --journal "$TMP/jd/j9" "$OLD" "$NEW"
[[ "$rc" == 0 ]] && same sbx-aaaa "$NEW" && same sbx-cccc "$NEW" && [[ -f "$NEW/.lease-state/sbx-dddd.json" ]] || fail "the last budget run: rc $rc"
pass 'with budget 0 each run moves one key and exits 75 while keys are left; the runs together move every key'

# 10. No room for the copy: refused before anything moves (no_space), naming the reserve.
seed
MOCK_DF_AVAIL=10 xrun --journal "$TMP/jd/j10" "$OLD" "$NEW"
[[ "$rc" == 1 ]] && grep -q 'migrate-workspaces.sh: no_space: .*SBX_MIGRATE_RESERVE_KB' "$TMP/out" || fail "no room: rc $rc"
same sbx-aaaa "$OLD" && ! grep -q "^cp -a" "$TMP/cp.log" && ! compgen -G "$NEW/sbx-*" >/dev/null && ! compgen -G "$NEW/.migrating-*" >/dev/null || fail 'no room still copied'
pass 'a copy with no room for it is refused before anything is copied'

# 11. Usage: bad keys, paths, options.
for a in "--journal $TMP/jd/x $OLD" "--journal rel $OLD $NEW" "--journal $TMP/jd/x $OLD $NEW ../up" "--journal $TMP/jd/x $OLD $OLD/sub" "--bogus" "--budget x --journal $TMP/jd/x $OLD $NEW"; do
  # shellcheck disable=SC2086 # split on purpose: each case is an argument list
  run $a
  [[ "$rc" == 2 ]] || fail "'$a' was not a usage error: rc $rc"
done
run --journal "$TMP/jd/x" "$TMP/missing" "$NEW"
[[ "$rc" == 1 ]] && grep -q 'no_root' "$TMP/out" || fail "a missing root: rc $rc"
pass 'bad options, keys and paths are usage errors (exit 2); a missing root is no_root'

# 12. The verify covers the state file, the mtimes and the modes: each mismatch removes the copy and
#     keeps the source (exit 1 verify). A copy cut by a closing gate is a resume (75), not a failure.
# (Each case changes one thing of one item: a state file's content; a workspace file's mtime, mode or
# content at the same size and mtime, on sbx-aaaa, which has no state file.)
for c in MOCK_CP_CORRUPT_JSON:sbx-bbbb MOCK_CP_TOUCH:sbx-aaaa MOCK_CP_CHMOD:sbx-aaaa MOCK_CP_FLIP:sbx-aaaa; do
  m="${c%%:*}" k="${c#*:}"
  seed
  rc=0; env "$m=1" PATH="$XPATH" SBX_SHARED_STATE="$G" "$BASH" "$S" --journal "$TMP/jd/j12" "$OLD" "$NEW" "$k" >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 1 ]] && grep -q 'migrate-workspaces.sh: verify: ' "$TMP/out" || fail "$m: rc $rc"
  same "$k" "$OLD" && [[ "$(cat "$OLD/.lease-state/sbx-bbbb.json")" == *'"vm_id":"v1"}}' ]] || fail "$m: the source is not whole"
  ! compgen -G "$NEW/.migrating-*" >/dev/null && ! compgen -G "$NEW/.lease-state/.migrating-*" >/dev/null && [[ ! -e "$NEW/$k" ]] || fail "$m: a copy was left"
done
# A step that fails with the gate open is a failure (exit 1 io), the source kept.
seed
MOCK_CP_FAIL=1 xrun --journal "$TMP/jd/j12c" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 1 ]] && grep -q 'migrate-workspaces.sh: io: the copy of ' "$TMP/out" && same sbx-aaaa "$OLD" || fail "a failed copy with the gate open: rc $rc"
seed
MOCK_CP_FAIL_CLOSE=1 xrun --journal "$TMP/jd/j12b" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 75 ]] && grep -q "resume: the shared root's gate closed during" "$TMP/out" && same sbx-aaaa "$OLD" || fail "a copy cut by the gate: rc $rc"
touch "$G/ok"
pass 'the verify catches a state file, an mtime, a mode or a same-size content change (the copy removed, the source kept); a failed copy is io with the gate open, a resume when the gate closed under it'

# 13. Killed mid-copy (the journal at copying): the next run copies again and finishes; across a
#     mount no rename's room check applies to a rename: one mount with no room left still renames.
seed
MOCK_CP_KILL=1 xrun --journal "$TMP/jd/j13" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 137 && "$(last "$TMP/jd/j13" sbx-aaaa)" == copying ]] && same sbx-aaaa "$OLD" || fail "killed mid-copy: rc $rc"
[[ -d "$NEW/.migrating-sbx-aaaa" ]] || fail 'the kill left no partial copy'
# The partial copy's room is not counted against the copy again: the up-front check comes after
# it is removed (PR #1457 review).
MOCK_DF_AVAIL=100000000 MOCK_DF_NONE_IF="$NEW/.migrating-sbx-aaaa" xrun --journal "$TMP/jd/j13" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 ]] && same sbx-aaaa "$NEW" && [[ ! -e "$OLD/sbx-aaaa" && ! -e "$NEW/.migrating-sbx-aaaa" ]] || fail "the run after a mid-copy kill: rc $rc"
seed
rc=0; MOCK_DF_AVAIL=10 PATH="$TMP/dfbin:$PATH" SBX_SHARED_STATE="$G" "$BASH" "$S" --journal "$TMP/jd/j13b" "$OLD" "$NEW" >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 0 ]] && same sbx-aaaa "$NEW" || fail "a rename with no room left was refused: rc $rc"
rc=0; MOCK_DF_AVAIL=10 PATH="$TMP/dfbin:$PATH" SBX_SHARED_STATE="$G" "$BASH" "$S" --back --journal "$TMP/jd/j13b" "$OLD" "$NEW" sbx-aaaa >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 0 ]] && same sbx-aaaa "$OLD" || fail "a --back rename with no room left was refused: rc $rc"
pass 'a run killed mid-copy copies again and finishes, its partial copy removed before the room check; a rename (forward or --back) needs no room check'

# 14. --back leaves a .moved-<key> marker (its time, in seconds) in the root the key left, so the
#     worker there refuses a stale token's Exec for it; a forward move back into that root removes it.
seed
run --journal "$TMP/jd/j14" "$OLD" "$NEW"
run --back --journal "$TMP/jd/j14" "$OLD" "$NEW" sbx-aaaa sbx-bbbb
[[ "$rc" == 0 && "$(cat "$NEW/.moved-sbx-aaaa")" =~ ^[1-9][0-9]{9}$ && -f "$NEW/.moved-sbx-bbbb" && ! -e "$NEW/.moved-sbx-cccc" && ! -e "$OLD/.moved-sbx-aaaa" ]] ||
  fail "the markers after --back: $(ls -a "$NEW")"
run --list "$NEW"
grep -q moved "$TMP/out" && fail 'a marker is listed as a key'
run --journal "$TMP/jd/j14" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 && ! -e "$NEW/.moved-sbx-aaaa" && -f "$NEW/.moved-sbx-bbbb" ]] && same sbx-aaaa "$NEW" || fail 'a forward move did not remove its key'"'"'s marker only'
pass '--back marks each key it moves out of a root (.moved-<key>, the time); a forward move back into that root removes the mark'

# 15. a forward move into a marked root removes the mark only once the key is whole in place (final
#     review I3): a copy killed mid-way, or at its rename into place, leaves the mark (the root's
#     worker still refuses the key); the run that resumes it drops the mark after the key is in.
seed
run --journal "$TMP/jd/j15" "$OLD" "$NEW"
run --back --journal "$TMP/jd/j15" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 && -f "$NEW/.moved-sbx-aaaa" ]] && same sbx-aaaa "$OLD" || fail "the setup's --back: rc $rc"
rc=0; MOCK_CP_KILL=1 PATH="$XPATH" SBX_SHARED_STATE="$G" "$BASH" "$S" --journal "$TMP/jd/j15" "$OLD" "$NEW" sbx-aaaa >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 137 && "$(last "$TMP/jd/j15" sbx-aaaa)" == copying && -f "$NEW/.moved-sbx-aaaa" ]] || fail "a copy killed mid-way: rc $rc, mark $(cd "$NEW" && echo .moved-*)"
rc=0; MOCK_MV_KILL=1 PATH="$XPATH" SBX_SHARED_STATE="$G" "$BASH" "$S" --journal "$TMP/jd/j15" "$OLD" "$NEW" sbx-aaaa >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 137 && "$(last "$TMP/jd/j15" sbx-aaaa)" == copied && -f "$NEW/.moved-sbx-aaaa" ]] || fail "a copy killed at its rename into place: rc $rc, mark $(cd "$NEW" && echo .moved-*)"
xrun --journal "$TMP/jd/j15" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 && ! -e "$NEW/.moved-sbx-aaaa" ]] && same sbx-aaaa "$NEW" || fail "the resumed copy: rc $rc, mark $(cd "$NEW" && echo .moved-*)"
# A run killed after its move but before the unmark: the next run drops the mark, moving nothing.
run --back --journal "$TMP/jd/j15" "$OLD" "$NEW" sbx-aaaa
run --journal "$TMP/jd/j15" "$OLD" "$NEW" sbx-aaaa
date +%s >"$NEW/.moved-sbx-aaaa"
run --journal "$TMP/jd/j15" "$OLD" "$NEW" sbx-aaaa
[[ "$rc" == 0 && ! -e "$NEW/.moved-sbx-aaaa" ]] && same sbx-aaaa "$NEW" || fail "a mark left after the move: rc $rc"
pass 'a forward move into a marked root keeps the mark until the key is whole in place, and drops it then (or at the next run)'

echo 'all migrate-workspaces.sh tests passed'
