#!/usr/bin/env python3
"""Verify the durable audit store's segments offline: the chain, the seals, and an anchor kept elsewhere.

    python3 verify-audit.py SEGMENT_OR_DIR ... [--head STREAM=sha256:HEX[@COUNT] ...] [--json]

A segment is a file of canonical-JSON lines, one record per line (schema moca-audit-record/1). Each line is
{schema, stream, seq, kind, prev, at, subject, body}: `seq` counts from 1 per stream with no gaps, `prev` is the previous
record's digest (null for seq 1), and a record's digest is the sha256 of its canonical JSON, prev included, so the
digest is the chain hash. This is the provenance store's chain (provenance.ts, verify-provenance.py), so the
canonical form is imported from verify-provenance.py, beside this file, and the two can't drift.

`kind` is `entry` (body: {source_stream, source_id, entry}, source_stream being the record's own stream) or `seal`
(body: {count, first_seq, last_seq, head, last_source_id}). A seal closes a segment: its `head` is the digest of the
record before it, and the next segment starts with the record whose prev is the seal's own digest. A segment is one
file of one stream: a seal is its file's last record, and a new file starts right after a seal.

The chain alone shows an edit, a gap, a reordering and a duplicate. It can't show a truncated end or a rolled-back
file: only an anchor outside the file can, a seal or a head kept elsewhere (--head, as verify-provenance.py's). Each
finding is printed with its file, line, seq and class (serious, benign or stop). Benign findings are a torn last line
(a crash mid-write; reported, never repaired), a duplicate whose content is identical (an at-least-once replay), and
a store ahead of an older anchor. A stop is an unknown format: that stream isn't checked further, nor against its
anchor.

Memory: records are read one file at a time, and the verifier keeps one digest per entry (for duplicates), so its
memory grows with the store's entries. Measured: 200,000 entries in 10,000-entry segments peaked at about 52 MB of
Python allocations.

Not in this file's reach: a source gap (Redis trimmed before an entry was exported) needs the exporter's state and
the records of each Redis trim, and an orphan record exists only in the provenance store's layout.

Exit: 0 verified (benign findings allowed); 1 a serious finding; 2 usage, an unreadable file or an unknown format.
Standard library only; no cluster, no network.
"""
import argparse
import datetime
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import sys

SCHEMA = "moca-audit-record/1"
KINDS = {"entry", "seal"}
HERE = pathlib.Path(__file__).resolve().parent


def _canonical():
    """verify-provenance.py's canonical(), beside this file, or where VERIFY_PROVENANCE points (a checkout elsewhere)."""
    for p in (HERE / "verify-provenance.py", pathlib.Path(os.environ.get("VERIFY_PROVENANCE", "/nonexistent"))):
        if p.is_file():
            spec = importlib.util.spec_from_file_location("verify_provenance", p)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod.canonical
    sys.exit("verify-audit.py needs verify-provenance.py beside it (or VERIFY_PROVENANCE=<path>) for canonical JSON")


canonical = _canonical()


def digest(record):
    return "sha256:" + hashlib.sha256(canonical(record).encode("utf-8")).hexdigest()


def shown(value):
    """A value from a line, for a finding's detail: a string or number as its repr, cut short; a list or an object
    by its size only, so a value nested however deeply costs nothing to show (a repr would recurse into it)."""
    if isinstance(value, list):
        return f"a list of {len(value)} item(s)"
    if isinstance(value, dict):
        return f"an object of {len(value)} key(s)"
    text = repr(value)
    return text if len(text) <= 80 else text[:77] + "..."


def step_past(state, r, f=None, file_last=None):
    """Move a stream past a record that can't be checked, when its seq and digest can be read, so the record after
    it isn't reported as a gap or a broken chain as well. Its file and kind (when it's a known one) are kept for its
    stream only when it continues its file's last checked record's stream: a skipped line can't decide which stream
    a file holds, nor hide or invent a segment split."""
    if not isinstance(r, dict) or not isinstance(r.get("stream"), str) or not isinstance(r.get("seq"), int):
        return
    if not r["stream"]:
        return                    # no stream to step: shape_error calls an empty one "no stream"
    try:
        d = digest(r)
    except (ValueError, TypeError, RecursionError):
        return
    st = state.setdefault(r["stream"], {"prev": None, "seq": 0, "ids": {}, "first": None, "sealed_id": None,
                                        "last_id": None})
    st["prev"], st["seq"], st["last_prev"] = d, r["seq"], r.get("prev")
    if st["first"] is None:
        st["first"] = r["seq"]
    if f is not None and (file_last or {}).get(f, (None,))[0] == r["stream"]:
        kind = r.get("kind") if isinstance(r.get("kind"), str) and r.get("kind") in KINDS else None
        st["file"], st["kind"] = f, kind


def shape_error(r):
    """Why a parsed line isn't a record this verifier can check, or None: the shape and types, before any chain check."""
    if not isinstance(r, dict):
        return f"a JSON {type(r).__name__}, not an object"
    if not isinstance(r.get("stream"), str) or not r["stream"]:
        return "no stream"
    if not isinstance(r.get("seq"), int) or isinstance(r.get("seq"), bool) or r["seq"] < 1:
        return "seq is not an integer of 1 or more"
    if "prev" not in r or not (r["prev"] is None or isinstance(r["prev"], str)):
        return "prev is not a digest or null"
    if not isinstance(r.get("kind"), str) or r["kind"] not in KINDS:
        return f"kind {shown(r.get('kind'))} is neither entry nor seal"
    if not isinstance(r.get("subject"), str) or not r["subject"]:
        return "no subject"
    if not isinstance(r.get("at"), str) or not AT.match(r["at"]) or not real_time(r["at"]):
        return "at is not a real RFC 3339 UTC time in whole seconds (YYYY-MM-DDTHH:MM:SSZ)"
    b = r.get("body")
    if not isinstance(b, dict):
        return "body is not an object"
    is_int = lambda v, low: isinstance(v, int) and not isinstance(v, bool) and v >= low
    if r.get("kind") == "entry":
        if not isinstance(b.get("source_stream"), str) or not b["source_stream"]:
            return "entry body: no source_stream"
        if b["source_stream"] != r["stream"]:
            return (f"entry body: source_stream {shown(b['source_stream'])} is not the record's stream "
                    f"{shown(r['stream'])}")
        if not isinstance(b.get("source_id"), str) or not REDIS_ID.match(b["source_id"]):
            return "entry body: source_id is not a Redis stream id (<ms>-<seq>)"
        if not isinstance(b.get("entry"), dict):
            return "entry body: entry is not an object"
    if r.get("kind") == "seal":
        if not (is_int(b.get("count"), 0) and is_int(b.get("first_seq"), 1) and is_int(b.get("last_seq"), 0)):
            return "seal body: count, first_seq or last_seq is not an integer in range"
        if not (b.get("head") is None or (isinstance(b["head"], str) and DIGEST.match(b["head"]))):
            return "seal body: head is not a sha256 digest or null"
        if not isinstance(b.get("last_source_id"), str) or not REDIS_ID.match(b["last_source_id"]):
            return "seal body: last_source_id is not a Redis stream id (<ms>-<seq>)"
    return None


AT = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")
# ASCII digits only: Python's \d matches any Unicode digit. At most 20 digits each (a 64-bit value has at most 20),
# so int() can't fail
REDIS_ID = re.compile(r"^[0-9]{1,20}-[0-9]{1,20}$")
DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")


def real_time(at):
    """Whether a time in AT's form names a real date and time (month 13 or hour 99 doesn't)."""
    try:
        datetime.datetime.strptime(at, "%Y-%m-%dT%H:%M:%SZ")
        return True
    except ValueError:
        return False


def redis_id(sid):
    """A Redis stream id (`<ms>-<seq>`, already checked by shape_error) as a comparable pair."""
    ms, _, n = sid.partition("-")
    return int(ms), int(n)


SEGMENT = re.compile(r"^segment-([0-9]+)\.ndjson$")


def segment_order(f):
    """A segment's number, compared as a number, so segment-10000 follows segment-9999; others after, by name."""
    m = SEGMENT.match(f.name)
    return (0, int(m.group(1)), f.name) if m else (1, 0, f.name)


def read(paths):
    """Every line of every segment, in segment order: (file, line number, text or None if not UTF-8, has newline)."""
    files = []
    for p in map(pathlib.Path, paths):
        files += sorted(p.glob("*.ndjson"), key=segment_order) if p.is_dir() else [p]
    for f in files:
        lines = f.read_bytes().split(b"\n")
        for n, raw in enumerate(lines, 1):
            last = n == len(lines)
            if last and raw == b"":
                continue
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                text = None
            yield f, n, text, not last


def verify(paths, heads=None):
    """The findings: [{file, line, seq, case, class, detail}]. heads: {stream: (digest, count or None)}."""
    found = []
    # a finding's seq is the line's own only when it's an integer: any other value (e.g. a deeply nested list) could
    # not be printed or dumped as JSON
    add = lambda f, n, seq, case, cls, detail: found.append(
        {"file": str(f), "line": n, "seq": seq if isinstance(seq, int) and not isinstance(seq, bool) else None,
         "case": case, "class": cls, "detail": detail})
    state = {}            # stream -> {prev digest, seq, ids {source_id: digest}, open segment first seq}
    stopped = {}          # streams past a record of an unknown format: the last seq checked
    file_last = {}        # file -> (stream, kind) of its last checked record
    anchor_count = {s: c for s, (_, c) in (heads or {}).items() if c is not None}
    for f, n, text, newline in read(paths):
        if text is None:
            add(f, n, None, "malformed record", "serious", "the line isn't UTF-8")
            continue
        try:
            r = json.loads(text)               # NaN and Infinity parse as floats, which canonical() refuses
        except (ValueError, RecursionError):   # a line nested too deeply to parse is malformed, not a crash
            # torn: the file's last line, cut before its newline (a crash mid-write). Anything else that doesn't
            # parse is serious, a final line that ends with a newline included
            torn = not newline                  # only a file's last line can lack its newline
            add(f, n, None, "torn last line" if torn else "malformed record",
                "benign" if torn else "serious", "the line doesn't parse")
            continue
        if not newline:
            add(f, n, r.get("seq") if isinstance(r, dict) else None, "torn last line", "benign",
                "the last record has no newline")
            if not isinstance(r, dict):
                continue                 # a cut-off line that parses as something else: one finding, as torn
        if isinstance(r, dict) and isinstance(r.get("stream"), str) and r["stream"] in stopped:
            continue                     # past an unknown format: nothing further in this stream can be checked
        if isinstance(r, dict) and r.get("schema") != SCHEMA:
            add(f, n, r.get("seq"), "format or version unknown", "stop", f"schema {shown(r.get('schema'))}")
            if isinstance(r.get("stream"), str):
                stopped[r["stream"]] = state.get(r["stream"], {}).get("seq", 0)   # one finding, not a cascade
            continue
        bad = shape_error(r)
        if bad:
            add(f, n, r.get("seq") if isinstance(r, dict) else None, "malformed record", "serious", bad)
            step_past(state, r, f, file_last)
            continue
        try:
            d = digest(r)
            canon = canonical(r)
        except (ValueError, RecursionError) as e:   # a float, NaN, an unsafe integer, a non-ASCII key, a lone
            # surrogate, or a value nested too deeply for canonical()
            add(f, n, r.get("seq"), "malformed record", "serious", f"not canonical JSON: {e}")
            step_past(state, r, f, file_last)
            continue
        if canon != text:
            add(f, n, r.get("seq"), "edited record", "serious", "the line isn't the record's canonical form")
        st = state.setdefault(r["stream"], {"prev": None, "seq": 0, "ids": {}, "first": None, "sealed_id": None,
                                            "last_id": None})
        # a fork: the record before this one's seq again, with the same prev, so two records claim one place in
        # the chain (a writer that died after appending, and its restart appending at the same seq). One finding;
        # the chain then goes on from this record, as the restarted writer's next record does
        # (a byte-identical repeat of that record is no fork: the two don't disagree)
        fork = st["seq"] > 0 and r["seq"] == st["seq"] and r["prev"] == st.get("last_prev") and d != st["prev"]
        if fork:
            add(f, n, r["seq"], "fork", "serious",
                f"seq {r['seq']} again, with the same prev as the record before it: two records claim one place")
        if r["kind"] == "entry" and not fork:
            sid = (r.get("body") or {}).get("source_id")
            if sid in st["ids"]:
                same = st["ids"][sid] == digest(dict(r, seq=0, prev=None, at=None))
                # an at-least-once replay is appended and chained like any record: report it, and let it chain
                add(f, n, r["seq"], "duplicate, same content" if same else "duplicate, different content",
                    "benign" if same else "serious", f"source id {sid} again")
            elif st["last_id"] is not None and st["sealed_id"] is None and redis_id(sid) < redis_id(st["last_id"]):
                # one exporter reads one Redis stream in order, so its ids only grow
                add(f, n, r["seq"], "source ids out of order", "serious",
                    f"source id {sid} comes after {st['last_id']}")
            elif st["sealed_id"] is not None and redis_id(sid) <= redis_id(st["sealed_id"]):
                add(f, n, r["seq"], "seal and next segment disagree on the Redis id", "serious",
                    f"source id {sid} is not after the seal's last exported id {st['sealed_id']}")
            st["sealed_id"] = None
            st["ids"][sid] = digest(dict(r, seq=0, prev=None, at=None))
            if st["last_id"] is None or redis_id(sid) > redis_id(st["last_id"]):
                st["last_id"] = sid
        if fork:
            pass
        elif r["seq"] != st["seq"] + 1:
            case = "gap" if r["seq"] > st["seq"] + 1 else "reordering"
            add(f, n, r["seq"], case, "serious", f"expected seq {st['seq'] + 1}")
        elif r["prev"] != st["prev"]:
            add(f, n, r["seq"], "edited record", "serious",
                f"the record before this one was changed, or the chain is broken here: prev {r['prev']} "
                f"doesn't name it ({st['prev']})")
        if st["first"] is None:
            st["first"] = r["seq"]
        if r["kind"] == "seal":
            b = r.get("body") or {}
            # the seal attests its segment: the head before it, its first and last seq, its entry count, and the last
            # Redis id exported (the exporter resumes from it, so a low one would re-read exported entries)
            entries = r["seq"] - st["first"]
            wrong = [k for k, ok in (("head", b.get("head") == st["prev"]), ("last_seq", b.get("last_seq") == r["seq"] - 1),
                                     ("first_seq", b.get("first_seq") == st["first"]),
                                     ("count", b.get("count") == entries and entries >= 1),       # never an empty segment
                                     ("last_source_id", b.get("last_source_id") == st["last_id"])) if not ok]
            if wrong:
                add(f, n, r["seq"], "seal disagrees with its segment", "serious", f"{', '.join(wrong)} differs")
            st["first"] = None
            st["sealed_id"] = b.get("last_source_id")
        # a segment is one file of one stream: a seal ends its file, and a new file starts right after a seal
        holder = file_last.get(f)
        if holder is not None and holder[0] != r["stream"]:
            add(f, n, r["seq"], "file holds more than one stream", "serious",
                f"a record of {shown(r['stream'])} follows one of {shown(holder[0])} in the same file")
        elif holder is not None and holder[1] == "seal":
            add(f, n, r["seq"], "seal is not its file's last record", "serious",
                f"a record follows the seal at seq {st['seq']} in the same file")
        elif st.get("file") is not None and st["file"] != f and st.get("kind") != "seal":
            add(f, n, r["seq"], "segment split across files", "serious",
                f"the file starts at seq {r['seq']}, but the record before it in {st['file']} is not a seal")
        st["file"], st["kind"] = f, r["kind"]
        file_last[f] = (r["stream"], r["kind"])
        st["prev"], st["seq"], st["last_prev"] = d, r["seq"], r["prev"]
        if r["seq"] == anchor_count.get(r["stream"]):     # only the anchors' positions are kept, so memory stays flat
            st["at_anchor"] = d
    for stream, (head, count) in (heads or {}).items():
        st = state.get(stream)
        if stream in stopped:
            add("-", 0, stopped[stream], "anchor not checked", "stop",
                f"{stream} stopped at an unknown format after seq {stopped[stream]}: not verified against its anchor")
            continue
        if st is None:
            add("-", 0, None, "tail truncation", "serious", f"no record of {stream}, though its anchor names one")
        elif count is not None and st["seq"] > count and st.get("at_anchor") == head:
            # the anchor is older than the store, and the store's chain passes through it: nothing is wrong
            add("-", 0, st["seq"], "store ahead of its anchor", "benign",
                f"{stream}: the anchor at seq {count} is in the chain; the store goes on to seq {st['seq']}")
        elif st["prev"] != head or (count is not None and st["seq"] != count):
            behind = count is not None and st["seq"] < count
            add("-", 0, st["seq"], "tail truncation" if behind else "the head does not match the anchor",
                "serious", f"{stream}: head {st['prev']} at seq {st['seq']}, anchor {head} at {count}")
    return found


def main(argv=None):
    # a stream name or detail from the file is printed as is: a lone surrogate must not end the run
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="backslashreplace")
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("paths", nargs="+")
    ap.add_argument("--head", action="append", default=[], metavar="STREAM=sha256:HEX[@COUNT]")
    ap.add_argument("--json", action="store_true", help="print the findings as JSON")
    a = ap.parse_args(argv)
    heads = {}
    for h in a.head:
        stream, _, rest = h.partition("=")
        dig, _, count = rest.partition("@")
        if not stream or not DIGEST.match(dig) or (count and not re.fullmatch(r"[0-9]{1,19}", count)):
            ap.error(f"not STREAM=sha256:HEX[@COUNT] (64 lowercase hex digits; COUNT a whole number): {h!r}")
        heads[stream] = (dig, int(count) if count else None)
    try:
        found = verify(a.paths, heads)
    except OSError as e:
        print(f"unreadable: {e}", file=sys.stderr)
        return 2
    if a.json:
        print(json.dumps(found, indent=1))
    else:
        for x in found:
            print(f"{x['class']}: {x['case']}: {x['file']}:{x['line']} seq {x['seq']}: {x['detail']}")
        print(f"{sum(x['class'] == 'serious' for x in found)} serious, {sum(x['class'] == 'benign' for x in found)} benign")
    if any(x["class"] == "stop" for x in found):
        return 2
    return 1 if any(x["class"] == "serious" for x in found) else 0


if __name__ == "__main__":
    sys.exit(main())
