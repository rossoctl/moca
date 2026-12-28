#!/usr/bin/env bash
# deploy/sbx/migrate-workspaces.sh -- sbx-migrate-workspaces: moves a worker's workspaces into another
# worker's workspace root, journaled and reversible (host failover plan 5, D12). The host agent runs it
# in its --once unit to migrate a declared static worker's sandboxes into a store build's shared root
# (host-agent.sh's migration step), and to move them back for an undo or a rollback. Installed by
# deploy/sbx/install-host.sh --host-agent as $SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh.
#
#   migrate-workspaces.sh [--back] [--budget S] --journal FILE FROM TO [KEY...]
#   migrate-workspaces.sh --list ROOT
#
# FROM is the old worker's root, TO the new one's. Forward, each KEY (with none, every key --list
# finds in FROM) moves from FROM into TO; --back moves the listed KEYs (at least one) from TO into
# FROM. --list prints the keys of ROOT, one a line: each directory named as a workspace key (the
# worker's checkKey rule, ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$, so never .lease-state, a tombstone
# .reclaiming-*, a probe's _probe or .probe-<host>) and each key's .lease-state/<key>.json. A key's
# items are that directory and that state file, nothing else: the root's own markers stay.
#
# How a key moves:
#   - by rename(2) when FROM and TO are on one mount: a probe directory is renamed from one root to
#     the other first, and its device and inode compared (mv copies across mounts; a rename keeps
#     both). Mtimes and everything else are the rename's.
#   - otherwise (EXDEV) by a verified copy: the free space of TO's filesystem is checked first (the
#     keys' allocated size, du -sk, and SBX_MIGRATE_RESERVE_KB, default 1 GiB; a rename needs no
#     room and is never checked). du counts a sparse image's allocated blocks, which the sparse copy
#     keeps, so the check holds for it; a filesystem that cannot keep holes would need the image's
#     full size, which the check does not see. The directory to TO/.migrating-<key> and the state
#     file to TO/.lease-state/.migrating-<key>.json (dot names, which no worker reads as a key), with
#     cp -a (--sparse=always with GNU cp), synced; then the copy's listing compared with its source's
#     byte for byte (listing(): each entry's mtime, type, mode, path, a file's size and a link's
#     target in one find pass, then every file's sha256 in one batched pass). A mismatch removes the
#     copy and leaves the source (exit 1, verify). Then the copy is renamed into place, synced, and
#     only then is the source removed. A run killed mid-copy copies that key again from the start.
#   - before each key that needs any change, the shared root's gate is read
#     ($SBX_SHARED_STATE/ok, default /run/sbx/shared/ok): closed, the run stops (exit 75), and a later
#     run resumes. A step that fails while the gate is closed is a resume too, not a failure.
#   - --back first leaves a mark in the root each key leaves, TO/.moved-<key> holding the time in
#     seconds (mark_moved): the worker of that root refuses an Exec for the key, retryably, while the
#     mark is younger than a token's longest life, since a token minted before an undo still routes
#     there; its start sweep drops an old mark, and a forward move into that root removes it once the
#     key is whole in place (final review I3): while the files arrive, the root's worker, which may
#     be serving its own keys meanwhile, still refuses that key.
#   - the budget (--budget S, default 1800): once S seconds have passed, no further key is started
#     (exit 75 with keys left); one key is always done (0 does one key a run).
#
# The journal FILE (one line per step, `<key> <step>`, the key's last line its state; written and
# synced before each step) makes a killed run resume where it stopped and a --back undo exactly what
# moved. Its steps: renaming, renamed; copying, copied, removing, moved; present (nothing to move:
# already there, or nowhere); --back's the same with a back- prefix. What each says of the files:
#   copying    the source is whole; a .migrating- copy is garbage
#   copied     both whole: the source, and the verified copy (renamed into place or not)
#   removing   the copy is whole and in place (or still .migrating-); the source may be partly gone
#   renaming   each item is on one side or the other (a rename is atomic): the files decide
#   none, or the other direction's renamed/moved/present: the files decide; an item on both sides
#              is a conflict (exit 1), never guessed
# So --back after a forward run killed at any step returns the key whole, and a forward run after an
# undo's (or a rollback's) --back moves it again. A journal is the agent's ($SBX_SRV/migrate/<old id>)
# and outlives each run until the migration's outcome is acknowledged.
#
# Output: one JSON line per key that changed, {"migrate":<step>,"key":<key>}. Exit 0 when every key is
# where it should be; 75 to resume (the gate closed, the budget spent), the reason last on stderr;
# 1 on a failure, its last stderr line `migrate-workspaces.sh: <code>: <why>` with code verify,
# no_space, conflict, no_root or io; 2 for a usage error.
set -euo pipefail
export LC_ALL=C
ME=migrate-workspaces.sh
KEY_RE='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
PLAIN_RE='^/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$'
GATE_DIR="${SBX_SHARED_STATE:-/run/sbx/shared}"
RESERVE_KB="${SBX_MIGRATE_RESERVE_KB:-1048576}"
USAGE="usage: $ME [--back] [--budget S] --journal FILE FROM TO [KEY...] | --list ROOT"

die() { echo "$ME: $1: $2" >&2; exit 1; }
usage() { echo "$ME: $1 ($USAGE)" >&2; exit 2; }
resume() { echo "$ME: resume: $1" >&2; exit 75; }
LINUX=''; [[ "$(uname -s)" != Linux ]] || LINUX=1
# GNU stat on Linux, BSD stat elsewhere (a developer's Mac), each without following a link.
st() { if [[ -n "$LINUX" ]]; then stat -c "$1" -- "$2"; else stat -f "$3" "$2"; fi; }
mtime_of() { st %Y "$1" %m; }
size_of() { st %s "$1" %z; }
devino_of() { st %d:%i "$1" %d:%i; }
sha_of() { { sha256sum -- "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1; }
# sync_paths PATH...: fsync each (GNU sync with arguments, coreutils 8.24+); else the whole system.
sync_paths() { sync -- "$@" 2>/dev/null || sync; }
gate_ok() { [[ -e "$GATE_DIR/ok" ]]; }
# step_failed WHAT: a step that failed: a resume while the gate is closed (a cut under the run), else io.
step_failed() { gate_ok || resume "the shared root's gate closed during: $1"; die io "$1 failed"; }

# A key's items: its directory (a real one) and its state file (a regular one).
is_dir() { [[ -d "$1" && ! -L "$1" ]]; }
is_file() { [[ -f "$1" && ! -L "$1" ]]; }

list_keys() {
  local r="$1" p k
  {
    for p in "$r"/*; do
      k="${p##*/}"
      if [[ "$k" =~ $KEY_RE ]] && is_dir "$p"; then printf '%s\n' "$k"; fi
    done
    for p in "$r"/.lease-state/*.json; do
      k="${p##*/}"; k="${k%.json}"
      if [[ "$k" =~ $KEY_RE ]] && is_file "$p"; then printf '%s\n' "$k"; fi
    done
  } | sort -u
}

# The journal: the key's last step, and a step appended and synced.
jphase() { awk -v k="$1" '$1 == k && NF == 2 { p = $2 } END { print p }' "$JOURNAL" 2>/dev/null || true; }
jwrite() {
  (umask 077 && printf '%s %s\n' "$1" "$2" >>"$JOURNAL") || step_failed "the journal write ($JOURNAL)"
  sync_paths "$JOURNAL" "${JOURNAL%/*}"
}
said() { printf '{"migrate":"%s","key":"%s"}\n' "$2" "$1"; }

# listing PATH OUT: what the copy must keep of the tree at PATH (or the file), written to OUT and
# sorted: per entry its mtime (whole seconds), type, mode and path below PATH, a regular file's size
# and a link's target; then each regular file's sha256, in one batched pass (sha256sum over xargs).
# A directory's size is left out: it is the filesystem's own (CephFS reports the bytes below it).
# GNU find's -printf on Linux; elsewhere (a developer's Mac) BSD stat over find -exec, batched too.
GNU_FIND=''; ! find --version >/dev/null 2>&1 || GNU_FIND=1
listing() {
  local r="$1" out="$2"
  if [[ -n "$GNU_FIND" ]]; then
    {
      find "$r" ! -type f -printf '%T@ %y %m %l %P\0'
      find "$r" -type f -printf '%T@ f %m %s %P\0'
    } | sed -z 's/^\([0-9]*\)\.[0-9]* /\1 /' | sort -z >"$out"
    if is_dir "$r"; then
      (cd "$r" && find . -type f -print0 | sort -z | xargs -0 -r sha256sum --) >>"$out"
    else
      sha256sum <"$r" >>"$out"
    fi
  elif is_dir "$r"; then
    (cd "$r" && { find . ! -type f -exec stat -f '%m %HT %Lp %Y %N' {} +; find . -type f -exec stat -f '%m f %Lp %z %N' {} +; } | sort) >"$out"
    (cd "$r" && find . -type f -print0 | sort -z | xargs -0 shasum -a 256) >>"$out"
  else
    stat -f '%m f %Lp %z' "$r" >"$out"
    shasum -a 256 <"$r" >>"$out"
  fi
}
# same_tree A B: the listings of A and B are byte for byte the same.
same_tree() { listing "$1" "$SCRATCH/a" && listing "$2" "$SCRATCH/b" && cmp -s "$SCRATCH/a" "$SCRATCH/b"; }

# probe: whether S and T are on one mount (a rename keeps a probe directory's device and inode); once
# per run. The probe goes before any key moves, behind the gate (it writes both roots).
RENAME=''
probe() {
  local p=".migrate-probe-$$" a b
  [[ -z "$RENAME" ]] || return 0
  rm -rf -- "${S:?}/$p" "${T:?}/$p"
  mkdir -- "$S/$p" || step_failed "a probe directory in $S"
  a="$(devino_of "$S/$p")" || a=''
  if ! mv -- "$S/$p" "$T/$p"; then rm -rf -- "${S:?}/$p"; step_failed "the probe's move from $S to $T"; fi
  b="$(devino_of "$T/$p")" || b=''
  rm -rf -- "${T:?}/$p"
  if [[ -n "$a" && "$a" == "$b" ]]; then RENAME=yes; else RENAME=no; fi
}

CP_SPARSE=()
! cp --version >/dev/null 2>&1 || CP_SPARSE=(--sparse=always)

# space_check KEY...: TO's filesystem (T's) has room for the keys' items in S, and the reserve.
space_check() {
  local k p need=0 n avail
  for k in "$@"; do
    for p in "$S/$k" "$S/.lease-state/$k.json"; do
      [[ -e "$p" ]] || continue
      n="$(du -sk "$p" 2>/dev/null | awk '{ print $1 }')" || n=''
      [[ "$n" =~ ^[0-9]+$ ]] || step_failed "the size of $p"
      need=$((need + n))
    done
  done
  ((need > 0)) || return 0
  avail="$(df -Pk "$T" 2>/dev/null | awk 'NR == 2 { print $4 }')" || avail=''
  [[ "$avail" =~ ^[0-9]+$ ]] || step_failed "the free space of $T"
  ((avail >= need + RESERVE_KB)) ||
    die no_space "$T has $avail KiB free; the copy needs $need KiB and keeps $RESERVE_KB KiB in reserve (SBX_MIGRATE_RESERVE_KB)"
}

# The key's names on side R: its directory, its state file, and their copies in flight.
d_of() { printf '%s/%s' "$1" "$K"; }
l_of() { printf '%s/.lease-state/%s.json' "$1" "$K"; }
dm_of() { printf '%s/.migrating-%s' "$1" "$K"; }
lm_of() { printf '%s/.lease-state/.migrating-%s.json' "$1" "$K"; }
clean_copies() { rm -rf -- "$(dm_of "$1")" "$(lm_of "$1")" || step_failed "the removal of a copy in flight in $1"; }
clean_items() { rm -rf -- "$(d_of "$1")" "$(l_of "$1")" "$(dm_of "$1")" "$(lm_of "$1")" || step_failed "the removal of $K's items in $1"; sync_paths "$1"; }
in_side() { is_dir "$(d_of "$1")" || is_file "$(l_of "$1")"; }

# place: T's verified copies renamed into place (one dir, so a rename).
place() {
  local from to
  for from in "$(dm_of "$T")" "$(lm_of "$T")"; do
    [[ -e "$from" ]] || continue
    if [[ "$from" == "$(dm_of "$T")" ]]; then to="$(d_of "$T")"; else to="$(l_of "$T")"; fi
    [[ ! -e "$to" && ! -L "$to" ]] || die conflict "$to exists beside its verified copy $from"
    mv -- "$from" "$to" || step_failed "the rename of $from into place"
  done
  sync_paths "$T" "$T/.lease-state"
}

# finish_copy: from `copied` on: in place, the source removed, moved.
finish_copy() {
  place
  in_side "$T" || die conflict "the copy of $K in $T is gone: its source in $S is left as it is"
  jwrite "$K" "${PRE}removing"
  rm -rf -- "$(d_of "$S")" "$(l_of "$S")" || step_failed "the removal of $K's source in $S"
  sync_paths "$S" "$S/.lease-state"
  jwrite "$K" "${PRE}moved"
  said "$K" "${PRE}moved"
}

# fresh: the key's items in S moved to T, as the probe allows; T's leftovers of it removed first.
fresh() {
  local it items=() d l
  d="$(d_of "$S")" l="$(l_of "$S")"
  if is_dir "$d"; then items+=(d); fi
  if is_file "$l"; then items+=(l); fi
  clean_copies "$T"
  if ((${#items[@]} == 0)); then jwrite "$K" "${PRE}present"; said "$K" "${PRE}present"; return 0; fi
  [[ ! -f "$l" ]] || { [[ -d "$T/.lease-state" ]] || mkdir -m 0700 "$T/.lease-state"; } || step_failed "the state directory $T/.lease-state"
  probe
  if [[ "$RENAME" == yes ]]; then
    jwrite "$K" "${PRE}renaming"
    for it in "${items[@]}"; do
      if [[ "$it" == d ]]; then
        [[ ! -e "$(d_of "$T")" && ! -L "$(d_of "$T")" ]] || die conflict "$(d_of "$T") exists"
        mv -- "$d" "$(d_of "$T")" || step_failed "the rename of $d"
      else
        [[ ! -e "$(l_of "$T")" && ! -L "$(l_of "$T")" ]] || die conflict "$(l_of "$T") exists"
        mv -- "$l" "$(l_of "$T")" || step_failed "the rename of $l"
      fi
    done
    sync_paths "$S" "$T" "$S/.lease-state" "$T/.lease-state"
    jwrite "$K" "${PRE}renamed"
    said "$K" "${PRE}renamed"
    return 0
  fi
  space_check "$K"
  jwrite "$K" "${PRE}copying"
  for it in "${items[@]}"; do
    if [[ "$it" == d ]]; then
      cp -a ${CP_SPARSE[@]+"${CP_SPARSE[@]}"} -- "$d" "$(dm_of "$T")" || step_failed "the copy of $d"
      # Every entry synced, so the verify reads what a crash would leave.
      find "$(dm_of "$T")" -print0 | xargs -0 sh -c 'sync -- "$@" 2>/dev/null || sync' sync || step_failed "the sync of $(dm_of "$T")"
    else
      cp -a -- "$l" "$(lm_of "$T")" || step_failed "the copy of $l"
      sync_paths "$(lm_of "$T")"
    fi
  done
  sync_paths "$T" "$T/.lease-state"
  for it in "${items[@]}"; do
    if [[ "$it" == d ]]; then
      same_tree "$d" "$(dm_of "$T")" || { clean_copies "$T"; die verify "the copy of $d in $T does not match it (names, types, modes, sizes, mtimes, link targets or sha256): removed; the source is kept"; }
    else
      same_tree "$l" "$(lm_of "$T")" || { clean_copies "$T"; die verify "the copy of $l in $T does not match it (mode, size, mtime or sha256): removed; the source is kept"; }
    fi
  done
  jwrite "$K" "${PRE}copied"
  finish_copy
}

# mark_moved: --back's mark in the root the key leaves (S), .moved-<key> holding the time in seconds:
# its worker refuses an Exec for the key while the mark is young (a token minted before the undo still
# routes there), and the worker's start sweep drops an old one. A forward move into a root removes
# its key's mark (unmark) once the key is in place. Written first, before the key changes, and synced.
mark_moved() {
  local m="$S/.moved-$K"
  [[ -f "$m" ]] && return 0
  (umask 077 && date +%s >"$m.tmp" && mv -f -- "$m.tmp" "$m") || step_failed "the moved mark $m"
  sync_paths "$m" "$S"
}
unmark() {
  [[ -e "$T/.moved-$K" ]] || return 0
  gate_ok || resume "the shared root's gate is closed ($GATE_DIR/ok): $K's moved mark stays until it opens"
  rm -f -- "$T/.moved-$K" || step_failed "the removal of $T/.moved-$K"
  sync_paths "$T"
}

# move_key KEY: the key put in T (see the header for what each journal step says). WORK is set when
# it changed anything, for the budget.
move_key() {
  K="$1"
  local last it
  last="$(jphase "$K")"
  case "$last" in
  "${PRE}renamed" | "${PRE}moved" | "${PRE}present")
    # In place: a forward run killed before its unmark drops the mark now.
    [[ -n "$BACK" ]] || unmark
    return 0 ;;
  esac
  gate_ok || resume "the shared root's gate is closed ($GATE_DIR/ok): $K and the keys after it wait"
  WORK=1
  [[ -z "$BACK" ]] || mark_moved
  case "$last" in
  "${PRE}copying") fresh ;;
  "${PRE}copied" | "${PRE}removing") finish_copy ;;
  "${OPRE}copying")
    # The other direction's source, this one's T, is whole: its copy in flight in S is garbage.
    clean_copies "$S"; jwrite "$K" "${PRE}present"; said "$K" "${PRE}present" ;;
  "${OPRE}copied")
    # Both whole: T's is kept, S's copy goes (removing says so first).
    jwrite "$K" "${PRE}removing"; clean_items "$S"; jwrite "$K" "${PRE}present"; said "$K" "${PRE}present" ;;
  "${OPRE}removing")
    # The other direction's copy, in S, is the whole one: T's leftovers go, then it moves.
    clean_items "$T"; fresh ;;
  *)
    # The files decide; an item on both sides is never guessed.
    for it in d l; do
      if [[ "$it" == d ]]; then
        ! { is_dir "$(d_of "$S")" && { [[ -e "$(d_of "$T")" ]] || [[ -L "$(d_of "$T")" ]]; }; } ||
          die conflict "$(d_of "$S") and $(d_of "$T") both exist, and the journal says neither moved"
      else
        ! { is_file "$(l_of "$S")" && { [[ -e "$(l_of "$T")" ]] || [[ -L "$(l_of "$T")" ]]; }; } ||
          die conflict "$(l_of "$S") and $(l_of "$T") both exist, and the journal says neither moved"
      fi
    done
    clean_copies "$S"
    fresh ;;
  esac
  # Forward, the key is whole in T now: its mark there, if any, goes (never before: see the header).
  [[ -n "$BACK" ]] || unmark
}

main() {
  local back='' budget=1800 journal='' from to k n i
  if [[ "${1:-}" == --list ]]; then
    [[ $# -eq 2 && "$2" =~ $PLAIN_RE ]] || usage '--list takes one absolute ROOT'
    [[ -d "$2" ]] || die no_root "$2 is not a directory"
    list_keys "$2"
    return 0
  fi
  while (($#)); do
    case "$1" in
    --back) back=1; shift ;;
    --budget) [[ $# -ge 2 && "$2" =~ ^(0|[1-9][0-9]{0,4})$ ]] || usage '--budget takes whole seconds'; budget="$2"; shift 2 ;;
    --journal) [[ $# -ge 2 && "$2" =~ $PLAIN_RE ]] || usage '--journal takes an absolute FILE'; journal="$2"; shift 2 ;;
    --) shift; break ;;
    -*) usage "unknown option $1" ;;
    *) break ;;
    esac
  done
  [[ -n "$journal" ]] || usage 'no --journal'
  [[ $# -ge 2 ]] || usage 'FROM and TO are needed'
  from="$1" to="$2"; shift 2
  for k in "$from" "$to"; do [[ "$k" =~ $PLAIN_RE ]] || usage "$k is not a plain absolute path"; done
  [[ "$from" != "$to" && "$from" != "$to"/* && "$to" != "$from"/* ]] || usage 'FROM and TO must be apart'
  for k in "$@"; do [[ "$k" =~ $KEY_RE ]] || usage "'$k' is not a workspace key"; done
  [[ -z "$back" || $# -gt 0 ]] || usage '--back moves the listed keys only: name them'
  for k in "$from" "$to"; do is_dir "$k" || die no_root "$k is not a directory"; done
  [[ -d "${journal%/*}" ]] || die io "the journal's directory ${journal%/*} does not exist"
  JOURNAL="$journal"
  SCRATCH="$(mktemp -d)" || die io 'no scratch directory for the verify'
  trap 'rm -rf -- "$SCRATCH"' EXIT
  BACK="$back"
  if [[ -n "$back" ]]; then S="$to" T="$from" PRE=back- OPRE=''; else S="$from" T="$to" PRE='' OPRE=back-; fi
  local keys=()
  if (($#)); then keys=("$@"); else while IFS= read -r k; do keys+=("$k"); done < <(list_keys "$from"); fi
  ((${#keys[@]} > 0)) || return 0
  gate_ok || resume "the shared root's gate is closed ($GATE_DIR/ok): nothing moved"
  # With a copy ahead, the room for all of it first (each key checks its own again).
  probe
  if [[ "$RENAME" == no ]]; then
    local todo=()
    for k in "${keys[@]}"; do
      case "$(jphase "$k")" in
      "${PRE}renamed" | "${PRE}moved" | "${PRE}present" | "${PRE}copied" | "${PRE}removing") ;;
      # A killed run's partial copy is garbage (`copying`): removed before the count, so the room
      # it holds is not counted against the copy that replaces it (PR #1457 review).
      "${PRE}copying") K="$k" && clean_copies "$T" && todo+=("$k") ;;
      *) todo+=("$k") ;;
      esac
    done
    ((${#todo[@]} == 0)) || space_check "${todo[@]}"
  fi
  local t0=$SECONDS
  n=${#keys[@]}
  for ((i = 0; i < n; i++)); do
    WORK=''
    move_key "${keys[$i]}"
    if [[ -n "$WORK" ]] && ((i + 1 < n && SECONDS - t0 >= budget)); then
      resume "the budget of $budget s is spent: $((n - i - 1)) key(s) left for the next run"
    fi
  done
}

main "$@"
