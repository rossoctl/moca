package vmpool

import (
	"context"
	"fmt"
	"strings"
	"testing"
)

// ConsoleTail makes every fakeVM a consoleTailer, reporting whatever the test put on the
// launcher's console -- "" by default, which is a healthy restored guest: it does not boot,
// and command output travels over vsock, not the serial port.
func (v *fakeVM) ConsoleTail() string { return v.lc.getConsole() }

func captureConsole(t *testing.T) *[]string {
	t.Helper()
	var lines []string
	prev := consoleLog
	consoleLog = func(format string, a ...any) { lines = append(lines, fmt.Sprintf(format, a...)) }
	t.Cleanup(func() { consoleLog = prev })
	return &lines
}

// The point of #857 R5: after a guest dies, its console is in the journal, found by the
// same workspace_key as every other line for that session.
func TestAFailedExecLogsTheGuestConsole(t *testing.T) {
	p, lc, _ := testPool(t)
	lc.setConsole("[  512.004] Kernel panic - not syncing: Attempted to kill init!\nCPU: 0 PID: 1")
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		return Result{}, fmt.Errorf("guest: EOF")
	})
	lines := captureConsole(t)

	if _, err := p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}); err == nil {
		t.Fatal("Exec succeeded, want the fake's guest error")
	}
	if len(*lines) != 1 {
		t.Fatalf("got %d console lines, want 1: %q", len(*lines), *lines)
	}
	line := (*lines)[0]
	for _, want := range []string{`workspace_key="k1"`, "reason=run", "Kernel panic"} {
		if !strings.Contains(line, want) {
			t.Errorf("console line %q lacks %s", line, want)
		}
	}
	// One journal record: the tail is quoted, so the guest's newlines cannot split the
	// line or forge a second one.
	if strings.Count(line, "\n") != 0 {
		t.Errorf("console line spans %d lines, want 1: %q", strings.Count(line, "\n")+1, line)
	}
}

// A Resume that fails is where a guest that died in the /workspace mount shows up.
func TestAFailedResumeLogsTheGuestConsole(t *testing.T) {
	p, lc, _ := testPool(t)
	lc.setConsole("virtio_blk: probe failed")
	lc.setResumeFn(func(*fakeVM, context.Context) error { return fmt.Errorf("mount: no such device") })
	lines := captureConsole(t)

	if _, err := p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}); err == nil {
		t.Fatal("Exec succeeded, want the fake's resume error")
	}
	if len(*lines) != 1 || !strings.Contains((*lines)[0], "reason=resume") {
		t.Fatalf("console lines = %q, want one with reason=resume", *lines)
	}
}

// A lease Exec logs it too: the lease path has its own Run (lease.go), and a lease VM is
// exactly the one that lives long enough to die between Execs.
func TestAFailedLeaseExecLogsTheGuestConsole(t *testing.T) {
	p, lc, _ := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("first", 1)) // the lease starts on a healthy guest
	lc.setConsole("BUG: unable to handle kernel paging request")
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		return Result{}, fmt.Errorf("guest: EOF")
	})
	lines := captureConsole(t)

	if _, err := p.Exec(t.Context(), "k", leaseExec("second", 1), &capturingSink{}); err == nil {
		t.Fatal("lease Exec succeeded, want the fake's guest error")
	}
	if len(*lines) != 1 || !strings.Contains((*lines)[0], "reason=lease_run") {
		t.Fatalf("console lines = %q, want one with reason=lease_run", *lines)
	}
}

// A silent console logs nothing: a successful Exec, and a failed one on a guest that
// printed nothing, must not leave a line for an operator to filter out.
func TestASilentConsoleLogsNothing(t *testing.T) {
	p, lc, _ := testPool(t)
	lines := captureConsole(t)
	if _, err := p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}); err != nil {
		t.Fatalf("Exec: %v", err)
	}
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { return Result{}, fmt.Errorf("guest: EOF") })
	if _, err := p.Exec(context.Background(), "k2", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}); err == nil {
		t.Fatal("Exec succeeded, want the fake's guest error")
	}
	if len(*lines) != 0 {
		t.Fatalf("console lines = %q, want none for a guest that printed nothing", *lines)
	}
}

// tailBuffer's "(none)" is an error message's filler, not a console: logConsoleTail must
// not turn it into a line claiming the guest said "(none)".
func TestLogConsoleTailSkipsTheEmptyTailFiller(t *testing.T) {
	lines := captureConsole(t)
	logConsoleTail("k1", noneVM{}, "run")
	if len(*lines) != 0 {
		t.Fatalf("console lines = %q, want none", *lines)
	}
}

type noneVM struct{ noSeamVM }

func (noneVM) ConsoleTail() string { return "(none)" }

// A VM that cannot report a console (CHV, a VM built outside the launcher) logs nothing
// rather than an empty console presented as fact.
func TestLogConsoleTailSkipsAVMWithoutTheSeam(t *testing.T) {
	lines := captureConsole(t)
	logConsoleTail("k1", noSeamVM{}, "run")
	if len(*lines) != 0 {
		t.Fatalf("console lines = %q, want none", *lines)
	}
}
