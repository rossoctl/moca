#!/usr/bin/env python3
"""Verify a Moca template provenance export offline (template lifecycle spec §7.2).

    python3 deploy/sbx/template-onboarding/verify-provenance.py EXPORT.json [--head STREAM=sha256:HEX ...]
        [--egress SANDBOX_ID=FILE ...]
    python3 deploy/sbx/template-onboarding/verify-provenance.py --store DIR [--head ...] [--egress ...]

EXPORT.json is the control plane's provenance export (schema moca-provenance-export/1). Needs only
Python 3's standard library and the file: no Moca, no cluster, no network. Checks every record's
digest (the sha256 of its canonical JSON), every stream's seq and prev chain up to its listed head
and count, every blob against its sha256, that each check cites a policy record and each gate a
blob of the export. An export can only prove itself consistent; --head compares a stream's head
with one kept elsewhere, which is what catches an export that dropped its latest records.

--egress (optional) checks a sandbox's egress log, as `GET /v1/sandboxes/{id}/egress
?format=ndjson` returned it, against the export: the sha256 of FILE's bytes and its line count must
be the `egress` of the newest `sandbox` record of that sandbox naming one (its end record, or a later
`state: egress` record). It prints the log's `dropped` and `complete` as recorded, with the reasons
(`droppedBy`: proxy, cap, budget, invalid) when the record names them; whether an
incomplete log still counts is the reader's call. Without --egress nothing about egress is checked.

The rules are the ones packages/control-plane/src/provenance.ts (verifyExport) applies; its test
runs this script on the same exports so the two cannot drift apart.

An export cannot show a fork. It is built from each stream's head, walked back by `prev`, so a record
no chain reaches is not in it: a dropped branch leaves an export that verifies. --store DIR reads the
store itself (the control plane's records/, heads/ and blobs/): it builds the export the head chains
give and checks it by the same rules, and also checks what only the directory can show:
  - each record file's name is the sha256 of its bytes, and those bytes are the record's canonical JSON;
  - every record lies on its stream's chain. One that doesn't is an orphan record, the trace a crash
    between the record write and the head move leaves (provenance.ts writes the record first); and a
    fork when the chain holds another record at the same seq, so two records claim one place in the
    stream (a restart appended past the orphan). Both fail: the orphan holds an event the chain lacks;
  - a file a write left behind (a *.tmp in records/, heads/ or blobs/) is reported, without failing alone;
  - a store copy with no blobs/ at all is reported once, and gate records' citations aren't checked there.

Exit: 0 verified; 1 a check failed (each printed); 2 usage or an unreadable file.
"""

import base64
import hashlib
import json
import os
import re
import sys

EXPORT_SCHEMA = "moca-provenance-export/1"
RECORD_SCHEMA = "moca-provenance-record/1"
KINDS = {"policy", "create", "gate", "build", "check", "activate", "deactivate", "tag", "visibility",
         "promote", "owner", "retire", "reject", "use", "sandbox", "session", "member", "role",
         "host", "migration", "copy"}
MEMBER_KINDS = {"member", "role"}  # the members stream's kinds, and the only ones it holds
HOSTS_KINDS = {"host"}  # the hosts stream's kinds (an admin's host-limit narrowing), and the only ones it holds
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
# A surrogate code point: in a Python str, only ever a lone one (canonical() refuses it).
LONE_SURROGATE_RE = re.compile("[\ud800-\udfff]")


def canonical(value):
    """Canonical JSON, byte for byte what provenance.ts's canonicalJson writes."""
    if value is None or isinstance(value, bool):
        return json.dumps(value)
    if isinstance(value, int):
        if abs(value) > 2**53 - 1:
            raise ValueError("canonical JSON holds safe integers only")
        return json.dumps(value)
    if isinstance(value, float):
        raise ValueError("canonical JSON holds integers only")
    if isinstance(value, str):
        # provenance.ts refuses a lone surrogate (LONE_SURROGATE_RE). json.loads turns a "\ud800"
        # escape into one, and a Python str holds a surrogate code point only when it is lone (a pair
        # decodes to one astral character), so any such code point is refused here as there.
        if LONE_SURROGATE_RE.search(value):
            raise ValueError("canonical JSON refuses a string holding a lone surrogate")
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical(v) for v in value) + "]"
    if isinstance(value, dict):
        parts = []
        for k in sorted(value):
            if not re.fullmatch(r"[\x20-\x7e]*", k):
                raise ValueError(f"canonical JSON keys are printable ASCII, got {k!r}")
            parts.append(json.dumps(k) + ":" + canonical(value[k]))
        return "{" + ",".join(parts) + "}"
    raise ValueError(f"canonical JSON refuses a {type(value).__name__}")


def digest(record):
    return "sha256:" + hashlib.sha256(canonical(record).encode("utf-8")).hexdigest()


def verify(doc, check_citations=True):
    errors = []
    if doc.get("schema") != EXPORT_SCHEMA:
        return [f"schema is {doc.get('schema')!r}, want {EXPORT_SCHEMA}"], []
    by_digest, by_stream = {}, {}
    for r in doc.get("records", []):
        try:
            d = digest(r)
        except ValueError as e:
            errors.append(f"a record of {r.get('stream')} is not canonical JSON: {e}")
            continue
        by_digest[d] = r
        by_stream.setdefault(r.get("stream"), []).append((d, r))
    blobs = set()
    for b in doc.get("blobs", []):
        data = base64.b64decode(b.get("base64", ""))
        if "sha256:" + hashlib.sha256(data).hexdigest() != b.get("sha256"):
            errors.append(f"blob {b.get('sha256')} does not match its bytes")
        else:
            blobs.add(b["sha256"])
    listed = set()
    for h in doc.get("streams", []):
        stream = h.get("stream")
        listed.add(stream)
        rs = by_stream.get(stream, [])
        prev = None
        for i, (d, r) in enumerate(rs):
            where = f"{stream} seq {r.get('seq')}"
            if r.get("schema") != RECORD_SCHEMA:
                errors.append(f"{where}: schema {r.get('schema')!r}")
            if r.get("seq") != i + 1:
                errors.append(f"{where}: expected seq {i + 1}")
            if r.get("prev") != prev:
                errors.append(f"{where}: prev {r.get('prev')} does not name the record before it ({prev})")
            kind = r.get("kind")
            if kind not in KINDS:
                errors.append(f"{where}: unknown kind {kind}")
            if (kind == "policy") != (stream == "policy"):
                errors.append(f"{where}: a {kind} record in stream {stream}")
            if (kind in MEMBER_KINDS) != (stream == "members"):
                errors.append(f"{where}: a {kind} record in stream {stream}")
            if (kind in HOSTS_KINDS) != (stream == "hosts"):
                errors.append(f"{where}: a {kind} record in stream {stream}")
            body = r.get("body") or {}
            if kind == "check":
                p = body.get("policy")
                if not (isinstance(p, str) and by_digest.get(p, {}).get("kind") == "policy"):
                    errors.append(f"{where}: check cites policy {p}, not a policy record of this export")
            if kind == "gate" and check_citations:
                g = body.get("record_sha256")
                if g not in blobs:
                    errors.append(f"{where}: gate cites {g}, not a blob of this export")
            prev = d
        if len(rs) != h.get("count"):
            errors.append(f"{stream}: {len(rs)} records, its head says {h.get('count')}")
        if prev != h.get("head"):
            errors.append(f"{stream}: the last record is {prev}, its head says {h.get('head')}")
    for s in by_stream:
        if s not in listed:
            errors.append(f"records of stream {s}, which has no head in the export")
    return errors, doc.get("streams", [])


def record_shape(r):
    """Why a parsed record file can't be placed on a chain, or None: its stream, seq and prev must be the kinds the
    chain walk keys on (anything else is reported, not looked up). The rest is verify()'s, on the chains."""
    if not isinstance(r, dict):
        return "not a JSON object"
    if not isinstance(r.get("stream"), str) or not r["stream"]:
        return "no stream"
    if not isinstance(r.get("seq"), int) or isinstance(r.get("seq"), bool) or r["seq"] < 1:
        return "seq is not an integer of 1 or more"
    if not (r.get("prev") is None or (isinstance(r.get("prev"), str) and DIGEST_RE.match(r["prev"]))):
        return "prev is not a sha256 digest or null"
    return None


def read_store(root):
    """A store directory (records/, heads/, blobs/) as the export its head chains give, and what only the directory
    can show: (doc, errors, notes, no_blobs). A record is read from its file and checked against its name and shape;
    each stream's chain is walked from its head by prev; a record no chain reaches is an orphan, or a fork when its
    stream's chain holds another record at the same seq. A malformed record or head is a finding and is skipped, so
    it can't stop the run or hide another finding; a stream whose chain walk breaks is one finding, and its records
    aren't checked further (no cascade)."""
    errors, notes = [], []
    records = {}
    rdir, hdir, bdir = (os.path.join(root, d) for d in ("records", "heads", "blobs"))
    if not os.path.isdir(rdir) or not os.path.isdir(hdir):
        raise OSError(f"{root} has no records/ and heads/ directory")
    for name in sorted(os.listdir(rdir)):
        if name.endswith(".tmp"):          # writeOnce writes <name>.<uuid>.tmp, then links it into place
            notes.append(f"records/{name}: left behind by a write that didn't finish")
            continue
        with open(os.path.join(rdir, name), "rb") as f:
            raw = f.read()
        d = "sha256:" + hashlib.sha256(raw).hexdigest()
        if name != d[len("sha256:"):] + ".json":
            errors.append(f"records/{name}: its bytes hash to {d}, not its name")
            continue
        try:
            r = json.loads(raw.decode("utf-8"))
            if canonical(r) != raw.decode("utf-8"):
                errors.append(f"records/{name}: not the record's canonical JSON")
                continue
        except (ValueError, UnicodeDecodeError, RecursionError) as e:
            errors.append(f"records/{name}: not a record: {e}")
            continue
        bad = record_shape(r)
        if bad:
            errors.append(f"records/{name}: not a record: {bad}")
            continue
        records[d] = r
    heads, chains, reached, cut = [], {}, set(), set()
    for name in sorted(os.listdir(hdir)):
        if not name.endswith(".json"):
            notes.append(f"heads/{name}: left behind by a head update that didn't finish")
            continue
        try:
            with open(os.path.join(hdir, name), encoding="utf-8") as f:
                h = json.load(f)
        except (OSError, ValueError, RecursionError) as e:
            errors.append(f"heads/{name}: not a head: {type(e).__name__}")
            continue
        stream = h.get("stream") if isinstance(h, dict) else None
        if not isinstance(stream, str) or name != hashlib.sha256(stream.encode("utf-8")).hexdigest() + ".json":
            errors.append(f"heads/{name}: not the head file of the stream it names")
            if isinstance(stream, str):
                cut.add(stream)            # one finding: its records aren't then each "a stream with no head"
            continue
        if not (isinstance(h.get("head"), str) and DIGEST_RE.match(h["head"]) and isinstance(h.get("count"), int)
                and not isinstance(h.get("count"), bool)):
            errors.append(f"heads/{name}: {stream}'s head is not a sha256 digest with an integer count")
            cut.add(stream)
            continue
        chain, at, broken = [], h.get("head"), False
        while at is not None:
            r = records.get(at)
            if r is None or at in reached:
                errors.append(f"{stream}: the chain from its head reaches {at}, which is "
                              f"{'not in records/ (or not a record)' if r is None else 'already on a chain'}: "
                              f"the stream's records aren't checked further")
                broken = True
                break
            reached.add(at)
            chain.append((at, r))
            at = r.get("prev")
        if broken:                       # one finding: its earlier records aren't orphans, nor its seqs gaps
            cut.add(stream)
            continue
        heads.append(h)
        chains[stream] = chain[::-1]
    by_seq = {}
    for stream, chain in chains.items():
        for d, r in chain:
            by_seq[(stream, r.get("seq"))] = d
    order = lambda x: (str(x[1].get("stream")), (0, x[1]["seq"]) if isinstance(x[1].get("seq"), int) else (1, 0))
    for d, r in sorted(records.items(), key=order):
        if d in reached or r["stream"] in cut:
            continue
        stream, seq = r.get("stream"), r.get("seq")
        twin = by_seq.get((stream, seq))
        if twin is not None:
            same = "the same prev" if records[twin].get("prev") == r.get("prev") else "a different prev"
            errors.append(f"{stream} seq {seq}: a fork: {d} is not on the chain, whose seq {seq} is {twin}, "
                          f"with {same}")
        elif stream in chains:
            errors.append(f"{stream} seq {seq}: an orphan record {d}: no chain reaches it")
        else:
            errors.append(f"records of stream {stream}, which has no head (seq {seq}, {d})")
    # the blobs the chains' gate records cite, as export() includes them; a store copy with no blobs/ at all
    # (records and heads only) can't show them, so that check is skipped there, with a note, not failed per gate
    chained = [r for s in chains for _, r in chains[s]]
    gates = [r.get("body") for r in chained if r.get("kind") == "gate"]
    cited = {b["record_sha256"] for b in gates if isinstance(b, dict) and isinstance(b.get("record_sha256"), str)}
    blobs, no_blobs = [], not os.path.isdir(bdir)
    if no_blobs:
        notes.append("no blobs/ in the store copy: gate records' citations not checked")
    else:
        for name in sorted(os.listdir(bdir)):
            if name.endswith(".tmp"):
                notes.append(f"blobs/{name}: left behind by a write that didn't finish")
                continue
            if "sha256:" + name in cited:
                with open(os.path.join(bdir, name), "rb") as f:
                    blobs.append({"sha256": "sha256:" + name, "base64": base64.b64encode(f.read()).decode("ascii")})
    doc = {"schema": EXPORT_SCHEMA, "records": chained, "blobs": blobs, "streams": heads}
    return doc, errors, notes, no_blobs


def check_egress(doc, sandbox_id, data):
    """The --egress check: FILE's sha256 and line count against the newest egress the export names."""
    named = None
    for r in doc.get("records", []):
        body = r.get("body") or {}
        if r.get("kind") == "sandbox" and body.get("sandboxId") == sandbox_id and isinstance(body.get("egress"), dict):
            named = body["egress"]
    if named is None:
        return [f"egress {sandbox_id}: no sandbox record of the export names its egress log"], None
    # Fail closed on the record's own shape: in Python True == 1 and 1.0 == 1, so `events` must be
    # a non-negative int that is not a bool, and `sha256` a sha256:<64 hex> string.
    events, digest = named.get("events"), named.get("sha256")
    shape = []
    if not isinstance(events, int) or isinstance(events, bool) or events < 0:
        shape.append(f"egress {sandbox_id}: the record's events is {events!r}, not a count")
    if not isinstance(digest, str) or not DIGEST_RE.match(digest):
        shape.append(f"egress {sandbox_id}: the record's sha256 is {digest!r}, not sha256:<64 hex>")
    if shape:
        return shape, None
    errors = []
    got = "sha256:" + hashlib.sha256(data).hexdigest()
    if got != named.get("sha256"):
        errors.append(f"egress {sandbox_id}: the file's sha256 is {got}, the record names {named.get('sha256')}")
    lines = data.count(b"\n")
    if lines != named.get("events") or (data and not data.endswith(b"\n")):
        errors.append(f"egress {sandbox_id}: the file has {lines} lines, the record names {named.get('events')} events")
    return errors, named


USAGE = ("usage: verify-provenance.py EXPORT.json|--store DIR [--head STREAM=sha256:HEX ...] "
         "[--egress SANDBOX_ID=FILE ...]")


def main(argv):
    # A report line echoes fields of the export (a stream, a head, a blob's sha256), and a string
    # read from it may hold a lone surrogate, which a UTF-8 stream refuses to write: escape it
    # instead, so every line is printed and no field can stop the report with a traceback.
    for out in (sys.stdout, sys.stderr):
        if hasattr(out, "reconfigure"):
            out.reconfigure(errors="backslashreplace")
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    store = argv[0] == "--store"
    if store and len(argv) < 2:
        print(USAGE, file=sys.stderr)
        return 2
    path, want, egress = argv[1 if store else 0], {}, {}
    rest = argv[2 if store else 1:]
    while rest:
        if rest[0] not in ("--head", "--egress") or len(rest) < 2 or "=" not in rest[1]:
            print(USAGE, file=sys.stderr)
            return 2
        key, value = rest[1].split("=", 1)
        if rest[0] == "--egress":
            try:
                with open(value, "rb") as f:
                    egress[key] = f.read()
            except OSError as e:
                print(f"verify-provenance.py: cannot read {value}: {e}", file=sys.stderr)
                return 2
            rest = rest[2:]
            continue
        stream, head = key, value
        if not DIGEST_RE.match(head):
            print(f"--head {stream}: {head!r} is not sha256:<64 hex>", file=sys.stderr)
            return 2
        want[stream] = head
        rest = rest[2:]
    found, notes = [], []
    try:
        if store:
            doc, found, notes, no_blobs = read_store(path)
        else:
            with open(path, encoding="utf-8") as f:
                doc = json.load(f)
    except (OSError, ValueError) as e:
        print(f"verify-provenance.py: cannot read {path}: {e}", file=sys.stderr)
        return 2
    errors, streams = verify(doc, check_citations=not (store and no_blobs))
    errors = found + errors
    heads = {h.get("stream"): h.get("head") for h in streams}
    for stream, head in want.items():
        if heads.get(stream) != head:
            errors.append(f"{stream}: the export's head is {heads.get(stream)}, the kept head is {head}")
    named = {}
    for sandbox_id, data in egress.items():
        errs, named[sandbox_id] = check_egress(doc, sandbox_id, data)
        errors.extend(errs)
    for n in notes:
        print(f"note {n}")
    for e in errors:
        print(f"FAIL {e}")
    if errors:
        return 1
    for h in streams:
        print(f"ok {h['stream']}: {h['count']} records, head {h['head']}")
    for sandbox_id, n in named.items():
        if n is None:
            continue
        state = "complete" if n.get("complete") else f"INCOMPLETE, {n.get('dropped')} dropped"
        by = n.get("droppedBy")
        if not n.get("complete") and isinstance(by, dict):
            why = ", ".join(f"{k} {v}" for k, v in sorted(by.items()) if isinstance(v, int) and v > 0)
            state += f" ({why})" if why else ""
        print(f"ok egress {sandbox_id}: {n.get('events')} events, {n.get('sha256')}, {state}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
