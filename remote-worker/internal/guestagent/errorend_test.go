package guestagent

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// #1117: an Exec's memory outcome on every path. These run on any OS: the per-Exec paths
// use the parked shell and a fake /proc/vmstat, never a real OOM.

// fakeVMStat points vmstatPath at a scratch vmstat whose oom_kill count is n, and returns
// its path, so a command can raise the count as an OOM kill in the guest would.
func fakeVMStat(t *testing.T, n string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "vmstat")
	if err := os.WriteFile(p, []byte("nr_free_pages 1000\noom_kill "+n+"\nnr_unevictable 0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prev := vmstatPath
	vmstatPath = p
	t.Cleanup(func() { vmstatPath = prev })
	return p
}

// bumpOOM is a command that sets the fake vmstat's oom_kill count to n.
func bumpOOM(path, n string) string {
	return "printf 'nr_free_pages 1000\\noom_kill " + n + "\\n' > '" + path + "'"
}

// A new host (ErrorEnd) gets the command's own timeout as an End: the exact timeout:N text
// in Error, and the guest peak and OOM kills measured up to the kill.
func TestAgentAnswersATimeoutWithAnEndWhenAsked(t *testing.T) {
	fakeMemUsed(t, 1000, 300)
	vs := fakeVMStat(t, "3")
	a := newTestAgent(t)
	_, _, end, errMsg := drive(t, a, Request{Command: bumpOOM(vs, "5") + "; sleep 30", TimeoutS: 1, CapBytes: 1 << 20, ErrorEnd: true}, nil)
	if errMsg != "" {
		t.Fatalf("agent sent KindError %q to a host that asked for an End", errMsg)
	}
	if end.Error != "timeout:1" || !IsTimeoutMessage(end.Error) {
		t.Fatalf("End.Error = %q, want exactly timeout:1", end.Error)
	}
	if end.GuestPeakKB != 700 {
		t.Errorf("End.GuestPeakKB = %d, want 700", end.GuestPeakKB)
	}
	if end.OOMKills == nil || *end.OOMKills != 2 {
		t.Errorf("End.OOMKills = %v, want 2 (5 - 3)", end.OOMKills)
	}
	if end.ExitCode != 0 || end.TeardownFailed || end.Aborted || end.Tracked != nil {
		t.Errorf("an error End carries success-only fields: %+v", end)
	}
}

// An old host (no ErrorEnd) gets what it always got: a KindError with the message only,
// byte-for-byte the timeout:N its lease handling matches.
func TestAgentKeepsKindErrorForAnOldHost(t *testing.T) {
	fakeMemUsed(t, 1000, 300)
	vs := fakeVMStat(t, "3")
	a := newTestAgent(t)
	_, _, _, errMsg := drive(t, a, Request{Command: bumpOOM(vs, "5") + "; sleep 30", TimeoutS: 1, CapBytes: 1 << 20}, nil)
	if errMsg != "timeout:1" {
		t.Fatalf("agent error = %q, want the KindError timeout:1", errMsg)
	}
}

// The case that most needs the signal: the parked shell itself killed (as by the OOM
// killer) before its sentinel. The error keeps its text, and the End says what was measured.
func TestAgentReportsADeadShellsOutcomeOnTheErrorEnd(t *testing.T) {
	vs := fakeVMStat(t, "0")
	a := newTestAgent(t)
	// $$ in the sourced subshell is the parked shell's pid.
	_, _, end, errMsg := drive(t, a, Request{Command: bumpOOM(vs, "1") + "; kill -KILL $$", CapBytes: 1 << 20, ErrorEnd: true}, nil)
	if errMsg != "" {
		t.Fatalf("agent sent KindError %q", errMsg)
	}
	if !strings.HasPrefix(end.Error, "parked shell ended before its sentinel") {
		t.Fatalf("End.Error = %q, want the dead shell's error", end.Error)
	}
	if end.OOMKills == nil || *end.OOMKills != 1 {
		t.Errorf("End.OOMKills = %v, want 1", end.OOMKills)
	}
}

// A success reports a measured 0 as 0 on the wire, and an unreadable count as no key, the
// "not measured" an old agent's End also reads as.
func TestAgentSendsOOMKillsZeroAndOmitsAnUnmeasuredCount(t *testing.T) {
	vs := fakeVMStat(t, "4")
	a := newTestAgent(t)
	_, _, end, errMsg := drive(t, a, Request{Command: "true", CapBytes: 1 << 20, ErrorEnd: true}, nil)
	if errMsg != "" || end.Error != "" {
		t.Fatalf("agent error: %q / %q", errMsg, end.Error)
	}
	if end.OOMKills == nil || *end.OOMKills != 0 {
		t.Fatalf("End.OOMKills = %v, want a measured 0", end.OOMKills)
	}
	if b, _ := json.Marshal(end); !bytes.Contains(b, []byte(`"oom_kills":0`)) {
		t.Fatalf("End %s lacks oom_kills:0", b)
	}

	if err := os.Remove(vs); err != nil {
		t.Fatal(err)
	}
	_, _, end, _ = drive(t, a, Request{Command: "true", CapBytes: 1 << 20}, nil)
	if end.OOMKills != nil {
		t.Fatalf("End.OOMKills = %d with no vmstat, want nil (not measured)", *end.OOMKills)
	}
	if b, _ := json.Marshal(end); bytes.Contains(b, []byte("oom_kills")) || bytes.Contains(b, []byte(`"error"`)) {
		t.Fatalf("End %s carries a key for an unmeasured count or no error", b)
	}
}

// Request.ErrorEnd and End's two new keys are omitempty: a request without the flag, and a
// plain success End, encode as they did before #1117.
func TestErrorEndKeysAreOmitEmpty(t *testing.T) {
	b, err := json.Marshal(Request{Command: "true"})
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(b, []byte("error_end")) {
		t.Fatalf("a request without the flag carries it: %s", b)
	}
	b, _ = json.Marshal(End{ExitCode: 3})
	if want := `{"exit_code":3,"dropped_stdout":0,"dropped_stderr":0}`; string(b) != want {
		t.Fatalf("End = %s, want %s", b, want)
	}
}

func TestErrorEndClipsTheMessageAndNeverSendsAnEmptyOne(t *testing.T) {
	long := strings.Repeat("é", maxEndError) // two bytes each: the clip falls inside a rune
	e := errorEnd(errors.New(long), End{ExitCode: 7, GuestPeakKB: 9, Aborted: true})
	if len(e.Error) > maxEndError || !strings.HasPrefix(long, e.Error) || e.Error == "" {
		t.Fatalf("clipped to %d bytes, want a valid prefix of at most %d", len(e.Error), maxEndError)
	}
	if e.ExitCode != 0 || e.Aborted || e.GuestPeakKB != 9 {
		t.Fatalf("errorEnd = %+v, want the figures only", e)
	}
	b, err := json.Marshal(End{Error: strings.Repeat("\x01", maxEndError)})
	if err != nil || len(b) > MaxFrame {
		t.Fatalf("a worst-case error End is %d bytes (%v), want at most MaxFrame", len(b), err)
	}
	if e := errorEnd(errors.New(""), End{}); e.Error == "" {
		t.Fatal("an empty message made an End that reads as a success")
	}
}
