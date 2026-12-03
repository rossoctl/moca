#!/usr/bin/env python3
"""test_verify_audit.py — the audit store's integrity cases, one fixture each, made from one valid stream by exactly one
change: an edit (with and without a recomputed chain), a gap, tail truncation, a torn last line, duplicates, reordering,
rollback, a missing segment, an unknown format, a seal that disagrees, source ids out of order, and malformed lines.
Each must give exactly its finding, and the valid stream none. No real data.

    VERIFY_PROVENANCE=<path to verify-provenance.py> python3 test_verify_audit.py
"""
import contextlib
import importlib.util
import io
import json
import pathlib
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("verify_audit", HERE / "verify-audit.py")
va = importlib.util.module_from_spec(spec)
spec.loader.exec_module(va)
STREAM = "sh:cp:audit"


def record(seq, prev, kind, body):
    return {"schema": va.SCHEMA, "stream": STREAM, "seq": seq, "kind": kind, "prev": prev,
            "at": f"2026-01-01T00:00:{seq:02d}Z", "subject": "exporter", "body": body}


def stream(n=6, seal_after=3):
    """n entries; a seal after the first `seal_after`, closing segment 1. Returns (segments, head, count)."""
    segs, cur, prev, seq, first = [], [], None, 0, 1
    for i in range(1, n + 1):
        seq += 1
        r = record(seq, prev, "entry", {"source_stream": STREAM, "source_id": f"1700000000000-{i}",
                                        "entry": {"event": "audit", "decision": "allow", "i": i}})
        cur.append(r)
        prev = va.digest(r)
        if i == seal_after:
            seq += 1
            s = record(seq, prev, "seal", {"count": seq - first, "first_seq": first, "last_seq": seq - 1, "head": prev,
                                           "last_source_id": f"1700000000000-{i}"})
            cur.append(s)
            prev = va.digest(s)
            segs.append(cur)
            cur, first = [], seq + 1
    segs.append(cur)
    return segs, prev, seq


def rechain(records):
    """The records with seq and prev recomputed from the first, as an attacker who rewrites the chain would."""
    prev, out = None, []
    for i, r in enumerate(records, 1):
        r = dict(r, seq=i, prev=prev)
        if r["kind"] == "seal":
            r["body"] = dict(r["body"], head=prev, last_seq=i - 1)
        out.append(r)
        prev = va.digest(r)
    return out, prev


def write(segs, raw=None):
    d = pathlib.Path(tempfile.mkdtemp())
    for k, seg in enumerate(segs, 1):
        text = raw[k - 1] if raw and raw[k - 1] is not None else "".join(va.canonical(r) + "\n" for r in seg)
        (d / f"segment-{k:04d}.ndjson").write_text(text)
    return d


def cases_of(found):
    return sorted((x["case"], x["class"]) for x in found)


class Cases(unittest.TestCase):
    def setUp(self):
        self.segs, self.head, self.count = stream()
        self.anchor = {STREAM: (self.head, self.count)}

    def check(self, segs, expect, raw=None, heads=None):
        found = va.verify([write(segs, raw)], self.anchor if heads is None else heads)
        self.assertEqual(cases_of(found), sorted(expect), found)

    def test_valid_stream_has_no_finding(self):
        self.check(self.segs, [])

    def test_01_edited_record(self):
        segs = json.loads(json.dumps(self.segs))
        segs[0][1]["body"]["entry"]["decision"] = "deny"            # the next record's prev no longer matches
        self.check(segs, [("edited record", "serious")])

    def test_02_edit_with_chain_recomputed(self):
        flat = [r for s in self.segs for r in s]
        flat[1] = json.loads(json.dumps(flat[1]))
        flat[1]["body"]["entry"]["decision"] = "deny"
        rechained, _ = rechain(flat)
        cut = len(self.segs[0])
        self.check([rechained[:cut], rechained[cut:]], [("the head does not match the anchor", "serious")])

    def test_03_gap(self):
        segs = json.loads(json.dumps(self.segs))
        del segs[1][1]
        self.check(segs, [("gap", "serious")])

    def test_04_tail_truncation(self):
        segs = json.loads(json.dumps(self.segs))
        segs[1] = segs[1][:-1]
        self.check(segs, [("tail truncation", "serious")])

    def test_05_torn_last_line(self):
        raw = [None, "".join(va.canonical(r) + "\n" for r in self.segs[1][:-1]) + va.canonical(self.segs[1][-1])[:20]]
        self.check(self.segs, [("torn last line", "benign"), ("tail truncation", "serious")], raw=raw)
        # without the anchor, only the torn line shows
        self.check(self.segs, [("torn last line", "benign")], raw=raw, heads={})

    def test_06_duplicate_same_content(self):
        segs = json.loads(json.dumps(self.segs))
        last = segs[1][-1]
        dup = dict(last, seq=last["seq"] + 1, prev=va.digest(last))
        segs[1].append(dup)
        self.check(segs, [("duplicate, same content", "benign")], heads={STREAM: (va.digest(dup), dup["seq"])})

    def test_07_duplicate_different_content(self):
        segs = json.loads(json.dumps(self.segs))
        last = segs[1][-1]
        dup = json.loads(json.dumps(dict(last, seq=last["seq"] + 1, prev=va.digest(last))))
        dup["body"]["entry"]["decision"] = "deny"
        segs[1].append(dup)
        self.check(segs, [("duplicate, different content", "serious")], heads={STREAM: (va.digest(dup), dup["seq"])})

    def test_08_reordering(self):
        segs = json.loads(json.dumps(self.segs))
        segs[1][0], segs[1][1] = segs[1][1], segs[1][0]
        found = va.verify([write(segs)], self.anchor)
        self.assertIn(("gap", "serious"), cases_of(found))          # seq jumps forward, then back
        self.assertIn(("reordering", "serious"), cases_of(found))

    def test_09_rollback(self):
        segs, _, _ = stream(n=4)                                    # an older, consistent copy of the store
        self.check(segs, [("tail truncation", "serious")])

    def test_10_missing_segment(self):
        segs = json.loads(json.dumps(self.segs))
        self.check([segs[1]], [("gap", "serious")], heads={})        # segment 2 starts past seq 1

    def test_14_seal_and_next_segment_disagree(self):
        segs = json.loads(json.dumps(self.segs))
        segs[0][-1]["body"]["last_source_id"] = "1700000000000-9"   # the seal says later ids were exported
        # re-chain from the edited seal so only the id disagreement remains
        flat, _ = rechain([r for s in segs for r in s])
        seal_at = len(segs[0])
        found = va.verify([write([flat[:seal_at], flat[seal_at:]])], {})
        # the seal claims a later id than its segment's entries reached, and the next segment starts below it
        self.assertEqual(cases_of(found), [("seal and next segment disagree on the Redis id", "serious"),
                                           ("seal disagrees with its segment", "serious")])

    def test_12_unknown_format(self):
        segs = json.loads(json.dumps(self.segs))
        segs[0][0]["schema"] = "moca-audit-record/9"
        found = va.verify([write(segs)], {})
        self.assertEqual(found[0]["class"], "stop")

    def test_seal_disagreeing(self):
        # each attested field, wrong on its own; the chain is recomputed so only the seal's claim differs
        for field, value in (("first_seq", 2), ("count", 0), ("count", 999), ("last_source_id", "1700000000000-1")):
            segs = json.loads(json.dumps(self.segs))
            segs[0][-1]["body"][field] = value
            flat, _ = rechain([r for s in segs for r in s])
            cut = len(segs[0])
            found = va.verify([write([flat[:cut], flat[cut:]])], {})
            self.assertIn(("seal disagrees with its segment", "serious"), cases_of(found), (field, value))
            self.assertIn(field, [x["detail"] for x in found if x["case"].startswith("seal")][0])

    def test_malformed_lines_are_findings_not_crashes(self):
        # each is one line in place of the first record; the verifier reports it and checks the rest
        good = "".join(va.canonical(r) + "\n" for r in self.segs[0][1:])
        first = self.segs[0][0]
        lines = {
            "a float": va.canonical(dict(first, seq=1)).replace('"seq":1', '"seq":1.5'),
            "NaN": va.canonical(first).replace('"i":1', '"i":NaN'),
            "an unsafe integer": va.canonical(first).replace('"i":1', '"i":9007199254740993'),
            "a non-ASCII key": va.canonical(first).replace('"i":1', '"\u00e9":1'),
            "a lone surrogate": va.canonical(first).replace('"allow"', '"\\ud800"'),
            "a JSON array": "[1]",
            "a JSON number": "5",
            "no seq": va.canonical({k: v for k, v in first.items() if k != "seq"}),
            "a string seq": va.canonical(dict(first, seq="1")),
            "no subject": va.canonical({k: v for k, v in first.items() if k != "subject"}),
            "no at": va.canonical({k: v for k, v in first.items() if k != "at"}),
            "an integer at": va.canonical(dict(first, at=1)),
            "an at that isn't a time": va.canonical(dict(first, at="not-a-time")),
            "an at with fractional seconds": va.canonical(dict(first, at="2026-01-01T00:00:01.5Z")),
            "an at not in UTC": va.canonical(dict(first, at="2026-01-01T00:00:01+01:00")),
            "an at that isn't a real time": va.canonical(dict(first, at="2026-13-45T99:99:99Z")),
            "an entry's source_id an object": va.canonical(dict(first, body=dict(first["body"], source_id={"x": 1}))),
            "an entry's source_id a list": va.canonical(dict(first, body=dict(first["body"], source_id=[1]))),
            "an entry's source_id not a Redis id": va.canonical(dict(first, body=dict(first["body"], source_id="x"))),
            "an entry's source_id in non-ASCII digits": va.canonical(dict(first, body=dict(first["body"],
                                                                                         source_id="\u0661-\u0660"))),
            "an entry without its entry": va.canonical(dict(first, body={k: v for k, v in first["body"].items()
                                                                          if k != "entry"})),
            "a kind that is an object": va.canonical(dict(first, kind={"entry": 1})),
            "an over-long source_id": va.canonical(dict(first, body=dict(first["body"], source_id="1" * 5000 + "-0"))),
            "a stream that is a list": va.canonical(dict(first, stream=["sh:cp:audit"])),
            "a stream that is an object": va.canonical(dict(first, stream={"x": 1})),
            "a source_stream not the record's stream": va.canonical(dict(first, body=dict(first["body"],
                                                                                         source_stream="sh:cp:other"))),
        }
        for why, line in lines.items():
            found = va.verify([write(self.segs, [line + "\n" + good, None])], {})
            kinds = cases_of(found)
            self.assertIn(("malformed record", "serious"), kinds, why)
        d = write(self.segs)
        seg = d / "segment-0001.ndjson"
        seg.write_bytes(b"\xff\xfe not utf-8\n" + seg.read_bytes())
        self.assertIn(("malformed record", "serious"), cases_of(va.verify([d], {})))

    def test_malformed_seal_bodies_are_findings(self):
        seal = self.segs[0][-1]
        for why, body in {"last_source_id an object": dict(seal["body"], last_source_id={"x": 1}),
                          "an over-long last_source_id": dict(seal["body"], last_source_id="1" * 5000 + "-0"),
                          "a bool count": dict(seal["body"], count=True),
                          "head not a digest": dict(seal["body"], head="x"),
                          "body null": None}.items():
            segs = json.loads(json.dumps(self.segs))
            segs[0][-1] = dict(seal, body=body)
            self.assertIn(("malformed record", "serious"), cases_of(va.verify([write(segs)], {})), why)

    def test_source_ids_out_of_order(self):
        segs = json.loads(json.dumps(self.segs))
        a, b = segs[1][0], segs[1][1]
        a["body"]["source_id"], b["body"]["source_id"] = b["body"]["source_id"], a["body"]["source_id"]
        flat, head = rechain([r for s in segs for r in s])
        cut = len(segs[0])
        self.assertEqual(cases_of(va.verify([write([flat[:cut], flat[cut:]])], {})),
                         [("source ids out of order", "serious")])

    def test_head_option_is_checked(self):
        for bad in ("s=sha256:ab@x", "s=sha256:ab", "s=" + "sha256:" + "0" * 64 + "@x", "=sha256:" + "0" * 64,
                    "s=" + "sha256:" + "0" * 64 + "@" + "1" * 4301):
            with self.assertRaises(SystemExit) as e:
                va.main(["/nonexistent", "--head", bad])
            self.assertEqual(e.exception.code, 2, bad)

    def test_empty_segment_is_never_sealed(self):
        # a segment holds at least one entry: a seal right after a seal (or as the first record) is a finding
        segs = json.loads(json.dumps(self.segs))
        seal = segs[0][-1]
        empty = dict(seal, body=dict(seal["body"], count=0, first_seq=seal["seq"] + 1, last_seq=seal["seq"]))
        flat, _ = rechain([r for s in segs for r in s][:len(segs[0])] + [empty] + segs[1])
        cut = len(segs[0])
        found = va.verify([write([flat[:cut], flat[cut:cut + 1], flat[cut + 1:]])], {})
        self.assertIn(("seal disagrees with its segment", "serious"), cases_of(found))

    def test_unknown_kind_is_one_finding(self):
        # an ill-typed kind is a malformed record; the stream steps past it, so nothing after it is reported
        segs = json.loads(json.dumps(self.segs))
        segs[1][0]["kind"] = "seel"
        flat, head = rechain([r for s in segs for r in s])
        cut = len(segs[0])
        self.assertEqual(cases_of(va.verify([write([flat[:cut], flat[cut:]])], {})), [("malformed record", "serious")])

    def test_unknown_schema_stops_the_stream(self):
        segs = json.loads(json.dumps(self.segs))
        segs[0][1]["schema"] = "moca-audit-record/9"
        found = va.verify([write(segs)], {})
        self.assertEqual([(x["case"], x["class"]) for x in found], [("format or version unknown", "stop")])

    def test_store_ahead_of_its_anchor(self):
        # an anchor from an older copy whose head is in the chain: benign; one that isn't in it: serious
        old, old_head, old_count = stream(n=4)
        self.check(self.segs, [("store ahead of its anchor", "benign")], heads={STREAM: (old_head, old_count)})
        self.check(self.segs, [("the head does not match the anchor", "serious")],
                   heads={STREAM: ("sha256:" + "0" * 64, old_count)})

    def test_deeply_nested_line_is_a_finding(self):
        # one appended line nested past the recursion limit: a finding, and the findings before it still come back
        segs = json.loads(json.dumps(self.segs))
        segs[1][1]["prev"] = "sha256:" + "0" * 64                 # a broken chain, the positive control
        deep = "[" * 100000 + "]" * 100000
        nested = dict(segs[1][0], body=dict(segs[1][0]["body"], entry={"x": 1}))
        raw = [None, "".join(va.canonical(r) + "\n" for r in segs[1]) + deep + "\n"]
        found = va.verify([write(segs, raw)], {})
        self.assertIn(("edited record", "serious"), cases_of(found))
        self.assertIn(("malformed record", "serious"), cases_of(found))
        # a value nested too deeply for canonical() inside an otherwise valid record is a finding too
        # built as text: json.dumps itself can't write a value this deep on every Python
        deep_rec = json.dumps(nested).replace('"entry": {"x": 1}', '"entry": {"v": ' + "[" * 5000 + "1" + "]" * 5000 + "}")
        self.assertIn("[[[", deep_rec)
        found2 = va.verify([write(self.segs, [None, deep_rec + "\n"])], {})
        self.assertIn(("malformed record", "serious"), cases_of(found2))

    def test_torn_last_line_that_is_not_an_object(self):
        # a last line cut mid-write can still parse as JSON that isn't an object: one benign finding, and no crash
        for tail in ("5", "[1]", '"x"', "true"):
            raw = [None, "".join(va.canonical(r) + "\n" for r in self.segs[1]) + tail]
            found = va.verify([write(self.segs, raw)], {})
            self.assertEqual(cases_of(found), [("torn last line", "benign")], tail)

    def test_anchor_naming_a_stream_with_no_records(self):
        self.check(self.segs, [("tail truncation", "serious")], heads={"sh:cp:other": ("sha256:" + "0" * 64, 1)})

    def test_malformed_seal_at_a_file_boundary(self):
        # stepping past a malformed seal keeps its file and kind, so the next file's first record isn't a split
        segs = json.loads(json.dumps(self.segs))
        segs[0][-1]["body"]["last_source_id"] = "not-an-id"
        flat, _ = rechain([r for s in segs for r in s])           # the chain runs through the malformed seal
        cut = len(segs[0])
        self.assertEqual(cases_of(va.verify([write([flat[:cut], flat[cut:]])], {})), [("malformed record", "serious")])
        # unchained, the changed seal also breaks the chain at the next record, as AUDIT-FORMAT.md says
        self.assertEqual(cases_of(va.verify([write(segs)], {})),
                         [("edited record", "serious"), ("malformed record", "serious")])

    def test_skipped_line_with_another_stream_is_one_finding(self):
        # a malformed line whose stream is empty, or another stream's, doesn't make its file look mixed
        first = self.segs[0][0]
        good = "".join(va.canonical(r) + "\n" for r in self.segs[0])
        for stream in ("", "sh:cp:other"):
            line = va.canonical(dict(first, stream=stream, subject=""))      # malformed: no subject
            found = va.verify([write(self.segs, [line + "\n" + good, None])], {})
            self.assertEqual(cases_of(found), [("malformed record", "serious")], stream)

    def test_skipped_line_does_not_decide_placement(self):
        # a malformed line that opens a file, or names another stream, neither hides a split nor reports one
        segs = json.loads(json.dumps(self.segs))
        a, b = segs[0][0], segs[0][1]                                 # seq 1-2: a segment with no seal
        seal = record(3, va.digest(b), "seal", {"count": 2, "first_seq": 1, "last_seq": 2, "head": va.digest(b),
                                                "last_source_id": b["body"]["source_id"]})
        seal["subject"] = ""                                          # malformed, but names kind seal
        nxt = record(4, va.digest(seal), "entry", {"source_stream": STREAM, "source_id": "1700000000000-9",
                                                   "entry": {"i": 9}})
        found = va.verify([write([[a, b], [seal, nxt]])], {})
        self.assertEqual(cases_of(found), [("malformed record", "serious"), ("segment split across files", "serious")])
        # a malformed line naming another stream, ahead of a valid segment, gives that stream no file
        other = [record(1, None, "entry", {"source_stream": "sh:cp:other", "source_id": "1-1", "entry": {}})]
        other[0]["stream"] = "sh:cp:other"
        other.append(dict(record(2, va.digest(other[0]), "entry", {"source_stream": "sh:cp:other", "source_id": "1-2",
                                                                    "entry": {}}), stream="sh:cp:other"))
        bad = dict(other[0], subject="", seq=7)
        audit = write([self.segs[0]], [va.canonical(bad) + "\n" + "".join(va.canonical(r) + "\n" for r in self.segs[0])])
        found = va.verify([audit, write([other])], {})
        # no split; the chain still sees the line's seq 7, so the stream's real seq 1 is out of order
        self.assertEqual(cases_of(found), [("malformed record", "serious"), ("reordering", "serious")])

    def test_fork(self):
        # a restart appends at the seq a dying writer already used, with the same prev: one "fork" finding, and the
        # chain goes on from the second record
        segs = json.loads(json.dumps(self.segs))
        last = segs[1][-1]
        again = json.loads(json.dumps(last))
        again["at"] = "2026-01-01T00:00:59Z"                               # written later, by the restart
        nxt = record(last["seq"] + 1, va.digest(again), "entry",
                     {"source_stream": STREAM, "source_id": "1700000000000-9", "entry": {"i": 9}})
        segs[1] += [again, nxt]
        self.assertEqual(cases_of(va.verify([write(segs)], {})), [("fork", "serious")])
        # a byte-identical repeat of the last record is no fork: it stays what it was (a duplicate, and its seq)
        segs = json.loads(json.dumps(self.segs))
        segs[1].append(json.loads(json.dumps(segs[1][-1])))
        found = cases_of(va.verify([write(segs)], {}))
        self.assertNotIn(("fork", "serious"), found)
        self.assertIn(("duplicate, same content", "benign"), found)

    def test_deeply_nested_fields_are_printed(self):
        # a field nested too deeply to repr() or dump must not end the run, in text or --json output
        base = va.canonical(self.segs[0][0])
        for depth in (3000, 100000):
            deep = "[" * depth + "]" * depth
            for field, value in (("seq", "1"), ("kind", '"entry"'), ("schema", '"' + va.SCHEMA + '"')):
                line = base.replace(f'"{field}":{value}', f'"{field}":{deep}', 1)
                self.assertIn(deep, line, field)
                d = write(self.segs, [line + "\n" + "".join(va.canonical(r) + "\n" for r in self.segs[0][1:]), None])
                for extra in ([], ["--json"]):
                    out = io.TextIOWrapper(io.BytesIO(), encoding="utf-8")    # main() reconfigures stdout
                    with contextlib.redirect_stdout(out):
                        code = va.main([str(d)] + extra)
                    self.assertIn(code, (1, 2), (depth, field, extra))
                    out.flush()
                    if extra:
                        found = json.loads(out.buffer.getvalue())
                        self.assertTrue(all(x["seq"] is None or isinstance(x["seq"], int) for x in found))

    def test_segment_placement(self):
        # a seal is its file's last record, and a new file starts right after a seal
        segs = json.loads(json.dumps(self.segs))
        moved = [segs[0][:-1], [segs[0][-1]] + segs[1]]              # the seal at the head of the next file
        self.assertIn(("segment split across files", "serious"), cases_of(va.verify([write(moved)], {})))
        split = [segs[0], segs[1][:1], segs[1][1:]]                  # one segment over two files, no seal between
        self.assertEqual(cases_of(va.verify([write(split)], {})), [("segment split across files", "serious")])
        merged = [segs[0] + segs[1]]                                 # a seal followed by records in its file
        self.assertEqual(cases_of(va.verify([write(merged)], {})), [("seal is not its file's last record", "serious")])
        other = dict(segs[1][0], stream="sh:cp:other", body=dict(segs[1][0]["body"], source_stream="sh:cp:other"),
                     seq=1, prev=None)
        mixed = [segs[0] + [other]]                                  # one file, two streams
        self.assertIn(("file holds more than one stream", "serious"), cases_of(va.verify([write(mixed)], {})))

    def test_stopped_stream_is_not_checked_against_its_anchor(self):
        segs = json.loads(json.dumps(self.segs))
        segs[1][0]["schema"] = "moca-audit-record/9"
        found = va.verify([write(segs)], self.anchor)
        self.assertEqual(sorted((x["case"], x["class"]) for x in found),
                         [("anchor not checked", "stop"), ("format or version unknown", "stop")])

    def test_segments_sort_as_numbers(self):
        d = write(self.segs)
        (d / "segment-0001.ndjson").rename(d / "segment-9999.ndjson")
        (d / "segment-0002.ndjson").rename(d / "segment-10000.ndjson")
        self.assertEqual(cases_of(va.verify([d], self.anchor)), [])

    def test_canonical_form_required(self):
        raw = [json.dumps(self.segs[0][0]) + "\n" + "".join(va.canonical(r) + "\n" for r in self.segs[0][1:]), None]
        found = va.verify([write(self.segs, raw)], self.anchor)
        self.assertEqual(cases_of(found), [("edited record", "serious")])


if __name__ == "__main__":
    unittest.main(verbosity=2)
