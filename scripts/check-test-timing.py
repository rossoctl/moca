#!/usr/bin/env python3
"""Flag time-dependent waits in Go and TypeScript tests.

A test that sleeps, polls, or bounds a call by wall-clock time passes on a quiet
machine and fails on a loaded one. This hook scans each test file it is given.
A line that needs real time carries `// timing: <reason>`, on it or in the
comment lines directly above it.

A duration is judged where it is written: in a timer call's arguments, which may
span lines; where a timeout, wait or deadline is set; in a timer-named option;
or in an `_MS` environment value. One passed through a variable is not seen.

The rules are in CLAUDE.md, "Tests and time".
"""

import ast
import os
import re
import sys

SLEEP_WHY = "sleeps for a fixed time. Block on the event the code or fake signals when it is done."
POLL_WHY = "polls until a condition holds. Block on the event that makes it hold."
ELAPSED_WHY = (
    "asserts on elapsed time. Assert on the outcome; to show a call does not wait on X, hold X until it returns."
)
TIMER_WHY = (
    "sets a real timeout. Use an hour or more when the test does not exercise it, "
    "and 0 or a past deadline when the test is about it expiring."
)

# A timeout, wait or deadline set as a field or by assignment.
TIMEOUT_SET = re.compile(r"\b\w*([Tt]imeout|[Ww]ait|[Dd]eadline)(Ms)?\s*(:|:?=)(?![=>])\s*([^,;}]*)")
# The same, for an option named for a timer: renewMs, minIdleMs, cancelPauseMs.
DELAY_WORDS = "Refresh Bound Idle Pause Cancel Backoff Interval Renew Lease Heartbeat Linger Grace Block Poll Retry Delay Ttl Settle Flush".split()
DELAY_SET = re.compile(
    r"\b(?:\w*(?:%s)|(?:%s))Ms\s*(:|:?=)(?![=>])\s*([^,;}]*)"
    % ("|".join(DELAY_WORDS), "|".join(w[0].lower() + w[1:] for w in DELAY_WORDS))
)
# A numeric `_MS` environment value however it is set (X_MS: '60', env['X_MS'] = '60',
# vi.stubEnv('X_MS', '60')),
# matched against the code with its strings kept.
ENV_MS_SET = re.compile(r"\b[A-Z][A-Z0-9_]*_MS['\"]?\]?\s*(?:[:=]|,)(?![=>])\s*['\"`]\s*([-+]?\d[\d_.]*)\s*['\"`]")
EXEMPT = re.compile(r"\btiming:\s*\S")
CLOSURE = re.compile(r"\bfunc\s*\(|=>")


class Go:
    # A duration of a microsecond or more, and a negated one, which makes a
    # deadline already past.
    UNIT = re.compile(r"\btime\.(Microsecond|Millisecond|Second|Minute)\b")
    NEGATED = re.compile(r"-\s*(\d+\s*\*\s*)?time\.(Microsecond|Millisecond|Second|Minute)\b")
    ELAPSED = re.compile(r"\btime\.(Since|Until)\(|\btime\.Now\(\)\.Sub\(")
    RULES = [
        (re.compile(r"\btime\.Sleep\("), SLEEP_WHY),
        (
            re.compile(r"\btime\.(After|Tick)\("),
            "a time limit beside a wait. Block on the event alone; go test's -timeout ends a real hang.",
        ),
        (re.compile(r"\b(Eventually\w*|Never)\("), POLL_WHY),
        (
            re.compile(r"\bruntime\.Gosched\("),
            "yields and hopes another goroutine ran. Block on a channel that goroutine closes.",
        ),
    ]
    TIMERS = re.compile(r"\b(WithTimeout|WithDeadline|WithTimeoutCause|WithDeadlineCause|NewTimer|NewTicker|AfterFunc)\(")
    LOG_CALL = re.compile(r"\.(Log|Logf|Error|Errorf|Fatal|Fatalf|Skip|Skipf|Print|Printf|Println)\(|\bslog\.\w+\(")
    # A timeout in a value compared against sets nothing.
    ASSERT_CALL = re.compile(r"\breflect\.DeepEqual\(")
    # Go's backquoted strings are raw: a backslash escapes nothing.
    RAW = "`"

    @classmethod
    def real_duration(cls, text):
        return bool(cls.UNIT.search(cls.NEGATED.sub("", text)))


class TS:
    # A millisecond count: literals joined by arithmetic, such as 60 * 60_000 or
    # 2 ** 31 - 1. A leading minus makes a deadline already past.
    NUM = r"\d[\d_]*(?:\.\d+)?"
    MS = re.compile(rf"(?<![\w.$])[-+]?\s*{NUM}(?:\s*(?:\*\*|[*/+-])\s*{NUM})*(?![\w.])")
    HOUR_MS = 3_600_000
    ELAPSED = re.compile(r"\b(Date|performance)\.now\(\)\s*-(?!\s*\d)|-\s*(Date|performance)\.now\(\)|\bprocess\.hrtime\b")
    RULES = [
        (re.compile(r"\b(setTimeout|setInterval|sleep)\(|\bscheduler\.wait\("), SLEEP_WHY),
        (re.compile(r"\b(waitFor|waitUntil|eventually)\(|\bexpect\.poll\("), POLL_WHY),
    ]
    TIMERS = re.compile(r"\bAbortSignal\.timeout\(")
    LOG_CALL = re.compile(r"\bconsole\.\w+\(|\.(log|debug|info|warn|error)\(")
    # A timeout in a matcher's expected value describes one; it sets nothing.
    ASSERT_CALL = re.compile(r"\.(toEqual|toStrictEqual|toMatchObject|toBe|toHaveBeenCalledWith|toHaveBeenLastCalledWith)\(")
    RAW = None

    @classmethod
    def real_duration(cls, text):
        # An arrow function's body is not a duration.
        if "=>" in text:
            return False
        for m in cls.MS.finditer(text):
            try:
                ms = eval_arith(m.group(0).replace("_", ""))
            except (SyntaxError, ValueError, ZeroDivisionError, OverflowError):
                continue
            # Node fires a delay above 2 ** 31 - 1 at once.
            if 0 < ms < cls.HOUR_MS or ms > 2**31 - 1:
                return True
        return False


def eval_arith(expr):
    """The value of an expression of number literals and + - * / **."""
    ops = {
        ast.Add: float.__add__,
        ast.Sub: float.__sub__,
        ast.Mult: float.__mul__,
        ast.Div: float.__truediv__,
        ast.Pow: float.__pow__,
    }

    def ev(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return float(node.value)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
            v = ev(node.operand)
            return -v if isinstance(node.op, ast.USub) else v
        if isinstance(node, ast.BinOp) and type(node.op) in ops:
            return ops[type(node.op)](ev(node.left), ev(node.right))
        raise ValueError(expr)

    return ev(ast.parse(expr.strip(), mode="eval").body)


LANGS = {".go": Go, ".ts": TS, ".tsx": TS, ".mts": TS, ".cts": TS}


def split_source(text, raw):
    """Each line's code and comment text, with string, rune and comment contents
    blanked out of the code, and its code with only the comments taken out. raw
    is the quote, if any, whose strings take no escapes."""
    code, comment, literal = [], [], []
    cur_code, cur_comment, cur_literal = [], [], []
    state = None  # None, "line", "block", or the open quote
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if c == "\n":
            code.append("".join(cur_code))
            comment.append("".join(cur_comment))
            literal.append("".join(cur_literal))
            cur_code, cur_comment, cur_literal = [], [], []
            if state in ("line", '"', "'"):
                state = None
        elif state == "line" or state == "block":
            if state == "block" and c == "*" and nxt == "/":
                state = None
                i += 1
            else:
                cur_comment.append(c)
        elif state in ('"', "'", "`"):
            cur_literal.append(c)
            if c == "\\" and state != raw:
                cur_literal.append(nxt)
                i += 1
            elif c == state:
                cur_code.append(c)
                state = None
        elif c == "/" and nxt == "/":
            state = "line"
            i += 1
        elif c == "/" and nxt == "*":
            state = "block"
            i += 1
        else:
            if c in ('"', "'", "`"):
                state = c
            cur_code.append(c)
            cur_literal.append(c)
        i += 1
    code.append("".join(cur_code))
    comment.append("".join(cur_comment))
    literal.append("".join(cur_literal))
    return code, comment, literal


def call_end(code, start):
    """The index of the parenthesis that closes the one opening at start."""
    depth = 0
    for j in range(start, len(code)):
        if code[j] == "(":
            depth += 1
        elif code[j] == ")":
            depth -= 1
            if depth == 0:
                return j
    return len(code)


def spans(pattern, src):
    """The argument spans of each call pattern matches."""
    if pattern is None:
        return []
    return [(m.end() - 1, call_end(src, m.end() - 1)) for m in pattern.finditer(src)]


def inside(pos, within):
    return any(a < pos < b for a, b in within)


def exempt(code, comment, n):
    """Whether line n, or the run of comment-only lines above it, says timing:."""
    if EXEMPT.search(comment[n]):
        return True
    k = n - 1
    while k >= 0 and not code[k].strip() and comment[k].strip():
        if EXEMPT.search(comment[k]):
            return True
        k -= 1
    return False


def findings(path):
    lang = LANGS.get(os.path.splitext(path)[1])
    if lang is None:
        return
    # Only \n ends a line, so nothing else may split one.
    with open(path, encoding="utf-8", newline="") as f:
        text = f.read()
    lines = text.split("\n")
    code, comment, literal = split_source(text, lang.RAW)
    src = "\n".join(code)
    asserted = spans(lang.ASSERT_CALL, src)
    lit_asserted = spans(lang.ASSERT_CALL, "\n".join(literal))
    lit_start = 0
    found = {}
    start = 0
    for n, line in enumerate(code):
        found[n] = [why for pattern, why in lang.RULES if pattern.search(line)]
        if any(
            lang.real_duration(m.group(4)) and not inside(start + m.start(), asserted)
            for m in TIMEOUT_SET.finditer(line)
        ) or any(
            lang.real_duration(m.group(2)) and not inside(start + m.start(), asserted)
            for m in DELAY_SET.finditer(line)
        ) or any(
            lang.real_duration(m.group(1)) and not inside(lit_start + m.start(), lit_asserted)
            for m in ENV_MS_SET.finditer(literal[n])
        ):
            found[n].append(TIMER_WHY)
        start += len(line) + 1
        lit_start += len(literal[n]) + 1
    # A timer call's arguments may span lines; it is reported where it starts.
    # A mark on any of its lines up to a closure argument's first exempts it, as a mark on a line
    # does for all it reports; one further inside the closure is for what the closure does.
    for m in lang.TIMERS.finditer(src):
        n = src.count("\n", 0, m.start())
        end = call_end(src, m.end() - 1)
        closure = CLOSURE.search(src, m.end(), end)
        last = src.count("\n", 0, closure.start() if closure else end)
        if any(EXEMPT.search(comment[k]) for k in range(n, last + 1)):
            continue
        if lang.real_duration(src[m.end() : end]) and TIMER_WHY not in found[n]:
            found[n].append(TIMER_WHY)
    # An elapsed time inside a log call's arguments is only reported.
    logged = spans(lang.LOG_CALL, src)
    for m in lang.ELAPSED.finditer(src):
        n = src.count("\n", 0, m.start())
        if not inside(m.start(), logged) and ELAPSED_WHY not in found[n]:
            found[n].append(ELAPSED_WHY)
    for n, whys in found.items():
        if whys and not exempt(code, comment, n):
            for why in whys:
                yield path, n + 1, why, lines[n].strip()


# Each fixture: an extension, a source, and the lines it must report. --self-check runs them, and
# CI does, so a rule that stops firing (or starts firing on what it allows) fails there.
SELF_CHECK = [
    # Sleeps, polls, and a timer beside a wait.
    (".ts", "await sleep(10);\nawait new Promise((r) => setTimeout(r, 5));\nawait vi.waitFor(() => x);", [1, 2, 3]),
    (".go", "time.Sleep(time.Millisecond)\nselect { case <-time.After(time.Second): }\nruntime.Gosched()", [1, 2, 3]),
    # A real timeout; an hour, 0, a past deadline, and a matcher's expected value are not.
    (".ts", "f({ timeoutMs: 50 });\nf({ timeoutMs: 3_600_000 });\nf({ timeoutMs: 0 });\nf({ deadline: -1 });\nexpect(x).toEqual({ timeoutMs: 50 });", [1]),
    (".go", "ctx, c := context.WithTimeout(ctx, time.Second)\nctx, c := context.WithTimeout(ctx, time.Hour)\nctx, c := context.WithTimeout(ctx, -time.Second)", [1]),
    # Names a timer goes by, after a prefix or alone; other names are not.
    (".ts", "f({ cancelPauseMs: 30 });\nf({ renewMs: 50 });\nf({ heartbeatMs: 50, graceMs: 40 });\nf({ minIdleMs: 50 });\nf({ someMs: 50, releasedMs: 5 });\nexpect(x).toEqual({ renewMs: 50 });", [1, 2, 3, 4]),
    # An _MS environment value, however it is set; a non-number and an hour are not.
    (".ts", "const e = { X_MS: '60' };\nprocess.env.X_MS = '60';\nvi.stubEnv('X_MS', ' 60 ');\nprocess.env['X_MS'] = '60';\nconst d = { X_MS: 'a knob (#439)' };\nconst h = { X_MS: '3600000' };\nexpect(x).toEqual({ X_MS: '60' });", [1, 2, 3, 4]),
    # Node fires a delay above 2 ** 31 - 1 at once.
    (".ts", "f({ timeoutMs: 2 ** 31 });\nf({ timeoutMs: 2 ** 31 - 1 });", [1]),
    # Elapsed time, unless it is only logged.
    (".ts", "const ms = Date.now() - start;\nconsole.log(Date.now() - start);", [1]),
    (".go", "d := time.Since(start)\nlog.Printf(\"took %v\", time.Since(start))\nt.Logf(\"took %v\", time.Since(start))\nfmt.Println(time.Since(start))\nslog.Info(\"took\", \"d\", time.Since(start))\ns := fmt.Sprint(time.Since(start) > time.Second)", [1, 6]),
    # A timeout in a value compared against.
    (".go", "if !reflect.DeepEqual(got, Config{Timeout: time.Second}) {\nc := Config{Timeout: time.Second}", [2]),
    # A timer call over several lines is reported where it starts, unless a line of it is marked.
    (".ts", "f(AbortSignal.timeout(\n  5000,\n));\nf(AbortSignal.timeout(\n  5000, // timing: a real probe\n));", [1]),
    (".go", "ctx, c := context.WithTimeout(ctx,\n\ttime.Second, // timing: a real probe\n)", []),
    # A mark inside a closure argument is for the closure, not the timer.
    (".go", "time.AfterFunc(50*time.Millisecond, func() {\n\tdone() // timing: unrelated\n})", [1]),
    (".go", "time.AfterFunc(50*time.Millisecond, func() { // timing: on the call's line\n\tdone()\n})", []),
    # A mark on the line or in the comment run just above it; a commented-out line is not code.
    (".ts", "f({ renewMs: 50 }); // timing: a real lease\n// timing: a real lease\nf({ renewMs: 50 });\n// f({ renewMs: 50 });", []),
]


def self_check():
    import tempfile

    failed = 0
    with tempfile.TemporaryDirectory() as d:
        for i, (ext, src, want) in enumerate(SELF_CHECK):
            path = os.path.join(d, f"f{i}{ext}")
            with open(path, "w", encoding="utf-8") as f:
                f.write(src + "\n")
            got = sorted({n for _, n, _, _ in findings(path)})
            if got != want:
                failed += 1
                print(f"self-check: fixture {i} ({ext}) reports lines {got}, want {want}")
    print("self-check: ok" if not failed else f"self-check: {failed} fixture(s) failed")
    return 1 if failed else 0


def main(paths):
    found = [f for path in paths for f in findings(path)]
    for path, n, why, line in found:
        print(f"{path}:{n}: {why}\n    {line}")
        # GitHub Actions shows this beside the line in the PR's diff.
        if os.environ.get("GITHUB_ACTIONS") == "true":
            print(f"::error file={path},line={n},title=Test depends on timing::{why}")
    if found:
        print(
            "\nThese tests depend on timing, so a slow CI runner can fail them. Wait on\n"
            "events instead: when the code has none to wait on, add a test hook it calls,\n"
            "or inject its clock or timers. Rules and examples:\n"
            "https://github.com/rossoctl/moca/blob/main/CLAUDE.md#tests-and-time\n"
            "\n"
            "A test that drives a real service, or measures how a cost scales, needs the\n"
            "clock: mark that line with `// timing: <reason>`, on it or just above it."
        )
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(self_check() if sys.argv[1:] == ["--self-check"] else main(sys.argv[1:]))
