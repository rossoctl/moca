# The durable audit store's file format (proposed)

The control plane's audit (the Redis stream `sh:cp:audit`) is trimmed and not chained, so it isn't durable or
verifiable on its own. This proposes a file format to keep it in: an append-only, hash-chained segment per period on
a persistent volume, the way the provenance store keeps its records. It comes with `verify-audit.py`, an offline
verifier, and its tests. The exporter that writes the format follows separately. Nothing here writes these files
yet.

## Records

One record per line of a segment file, each line exactly the record's canonical JSON, with a newline. The chain is
built the way the provenance store builds its chain. Canonical JSON means provenance.ts's `canonicalJson`: keys
sorted, no whitespace, safe integers only, no lone surrogates. The record shape is the audit store's own: like a
provenance record, it has a `subject`, but its kinds and body differ.

```json
{"at":"2026-11-22T04:14:00Z","body":{"entry":{…},"source_id":"1732245286000-0","source_stream":"sh:cp:audit"},"kind":"entry","prev":"sha256:…","schema":"moca-audit-record/1","seq":2025,"stream":"sh:cp:audit","subject":"exporter"}
```

| Field     | Meaning                                                                                                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`  | `moca-audit-record/1`; a verifier that doesn't know it stops, and never reports "verified"                                                                                                                                                        |
| `stream`  | the source stream, e.g. `sh:cp:audit`                                                                                                                                                                                                             |
| `seq`     | 1 for the stream's first record, then +1 with no gaps, across segments                                                                                                                                                                            |
| `kind`    | `entry` or `seal`                                                                                                                                                                                                                                 |
| `prev`    | the previous record's digest, or null for seq 1                                                                                                                                                                                                   |
| `at`      | RFC 3339 in UTC with whole seconds (`YYYY-MM-DDTHH:MM:SSZ`): when the exporter wrote it; checked                                                                                                                                                  |
| `subject` | who wrote it: `exporter` (or `exporter:<id>` when more than one runs)                                                                                                                                                                             |
| `body`    | for `entry`: `{source_stream, source_id, entry}`, the Redis entry as read, and its id (`<ms>-<seq>`, each part at most 20 digits); `source_stream` is the record's own `stream`. For `seal`: `{count, first_seq, last_seq, head, last_source_id}` |

A record's **digest** is `sha256:` plus the sha256 of its canonical JSON. `prev` is inside the hashed bytes, so the
digest is the chain hash, as in the provenance store.

## Segments and seals

- A segment is one file, `segment-<N>.ndjson`, appended to (O_APPEND) until it's closed. `<N>` counts from 1 and is
  compared as a number (`segment-10000` follows `segment-9999`), so zero padding is optional. A file holds one
  stream. The seal is its file's last record, and a new file starts right after a seal; the verifier reports a file
  with records of two streams, a seal followed by records in the same file, and a file that starts mid-segment.
- A `seal` record closes it. Its `head` is the digest of the record before it, `first_seq` and `last_seq` give the
  segment's range, `count` is its entries (`last_seq - first_seq + 1`; a segment holds at least one entry, so it's never 0), and
  `last_source_id` is the last exported Redis id, the source id of the segment's last entry. The verifier checks every
  one of these against the segment.
- The next segment's first record has the seal's own digest as `prev`. The chain runs on across segments.
- Within a stream, source ids only grow: one exporter reads one Redis stream in order. An id lower than one before it
  is a serious finding ("source ids out of order"); the same id again is a duplicate.
- The exporter resumes from the last seal's `last_source_id` (with no gap and no duplicate), and trims Redis only up to
  an id that has been exported and verified.

## Anchors

The chain alone can't show a truncated end or a rolled-back store. Only a copy of the head kept elsewhere can:

- the seals, for every closed segment;
- the exporter's own state (head digest and seq);
- an off-cluster copy of the latest head, taken with each backup.

`verify-audit.py --head STREAM=sha256:HEX@COUNT` checks against such a copy, as `verify-provenance.py --head` does.

## Content rules

The audit is content-free by design, and it stays so: no tokens, keys or secrets, no command text. Ids, codes,
decisions and times only. A scan before any copy leaves the cluster, as for the provenance copies.

## What the verifier reports

Each finding has its file, line, seq, case and class. A line that can't be checked is a serious `malformed
record` finding, and the rest are still checked:

- not UTF-8, not JSON, or not an object;
- a missing or ill-typed field, a `kind` other than `entry` or `seal` included;
- a value canonical JSON refuses (a float, NaN, an unsafe integer, a non-ASCII key, a lone surrogate);
- a line or value nested too deeply to parse or digest.

The stream steps past such a line when its `seq` and digest can be read, so an intact record after it isn't reported
too. A line whose content was changed as well still breaks the chain: the record after it then shows "edited record"
too. Which stream holds a file, and whether a seal is its file's last record, are judged from checked records
only. Whether a new file starts right after a seal is judged from checked records too, and from a skipped line only
when it continues the stream of its file's last checked record. So a skipped line can neither hide a segment split
nor report one, and after a malformed seal its segment's placement is checked only at the next file. A finding's `seq` is the line's own
when it is an integer, and null otherwise. A torn last line that parses as something other than an object is reported
once, as torn. An unknown `schema` is a `stop`: that stream isn't checked further, nor against its anchor, and nothing
about it is reported as verified.

An edit shows at the record after it, as "the record before this one was changed, or the chain is broken here". An
edit of the last record shows only against an anchor.

A record that repeats the seq of the record before it, with the same `prev` but different bytes, is a serious "fork":
two records claim one place in the chain. A byte-identical repeat is no fork, since the two don't disagree: it stays
a duplicate with the same content. That's what a writer leaves when it dies after appending a record but before its own state
moves, and a restart appends at the same seq again. It is one finding, not also a duplicate or a reordering, and the
chain goes on from the second record, as the restarted writer's next record does.

Against an anchor (`--head`):

- a store whose head and count match it verifies;
- a store behind it, or with no records of the anchored stream at all, is a serious "tail truncation";
- a store ahead of it, whose chain passes through the anchor's head at the anchor's count, is a benign "store ahead
  of its anchor" (the anchor is an older copy, such as a backup's);
- any other difference is a serious "the head does not match the anchor".

## The verifier and its cases

See `verify-audit.py`. `test_verify_audit.py` makes one fixture per case from one valid stream
by exactly one change. Each must give exactly its finding, and the valid stream none. It imports `canonical()` from
`verify-provenance.py` beside it, and `verify-audit.test.ts` runs it from vitest, as `provenance.test.ts` runs the
provenance verifier, so the two can't drift. Set `VERIFY_PROVENANCE` only when running from a checkout that lacks the
sibling file.
