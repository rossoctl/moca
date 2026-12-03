package guestagent

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// fakeMemUsed writes a /proc/meminfo with these KiB figures and points memInfoPath at it,
// restored on return. Returns the path so a test can rewrite it between samples.
func fakeMemUsed(t *testing.T, totalKB, availKB int64) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "meminfo")
	writeMeminfo(t, p, totalKB, availKB)
	prev := memInfoPath
	memInfoPath = p
	t.Cleanup(func() { memInfoPath = prev })
	return p
}

func writeMeminfo(t *testing.T, path string, totalKB, availKB int64) {
	t.Helper()
	body := fmt.Sprintf("MemTotal:        %d kB\nMemFree:          1000 kB\nMemAvailable:     %d kB\nBuffers:            12 kB\n",
		totalKB, availKB)
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("write meminfo: %v", err)
	}
}

func TestParseMemUsedKB(t *testing.T) {
	kb, ok := parseMemUsedKB([]byte("MemTotal:        1048576 kB\nMemFree: 900000 kB\nMemAvailable:     950000 kB\n"))
	if !ok || kb != 98576 {
		t.Fatalf("parseMemUsedKB = %d, %v; want 98576, true", kb, ok)
	}
	// Each of these must report "not measured" rather than a figure: a missing or
	// unparsable MemAvailable would otherwise read as the guest using all of its memory,
	// which is the one wrong answer that would make a template's size grow.
	for name, body := range map[string]string{
		"no MemAvailable": "MemTotal:        1048576 kB\nMemFree: 900000 kB\n",
		"no MemTotal":     "MemAvailable:     950000 kB\n",
		"empty":           "",
		"not kB":          "MemTotal: 1048576\nMemAvailable: 950000\n",
		"unparsable":      "MemTotal:        x kB\nMemAvailable:     950000 kB\n",
		"avail > total":   "MemTotal:        1000 kB\nMemAvailable:     2000 kB\n",
	} {
		if kb, ok := parseMemUsedKB([]byte(body)); ok || kb != 0 {
			t.Errorf("%s: parseMemUsedKB = %d, %v; want 0, false", name, kb, ok)
		}
	}
}

func TestMemPeakKeepsTheMaximumAcrossSamples(t *testing.T) {
	// Each reading is one sample's, the last one again once feed is closed: a send returns
	// only once a sample has taken it.
	feed, done := make(chan int64), make(chan struct{})
	var last int64
	prev := memUsed
	memUsed = func() (int64, bool) {
		select {
		case kb, ok := <-feed:
			if ok {
				last = kb
			}
		case <-done: // the test failed before closing feed
		}
		return last, true
	}
	t.Cleanup(func() { memUsed = prev })
	p := startMemPeak(time.Millisecond) // timing: paces the samples; the feed orders them
	stopped := false
	t.Cleanup(func() { // before memUsed is restored: no sample reads it after
		if !stopped {
			close(done)
			p.stopAndPeak()
		}
	})
	// The used figure rises to 600 and falls back before the stop: a sampler that read
	// only at the end, or only at the start, would report 400 or 100.
	giveUp := testwait.BeforeTimeout(t)
	for i, kb := range []int64{100, 600, 400} {
		select {
		case feed <- kb:
		case <-giveUp:
			t.Fatalf("the sampler took %d readings while the command ran: it does not sample on each tick", i)
		}
	}
	close(feed)
	stopped = true
	if got := p.stopAndPeak(); got != 600 {
		t.Fatalf("peak = %d, want the 600 KiB mid-command high-water mark", got)
	}
}

// A command shorter than one tick must still report a figure, or every fast Exec reads
// as "not measured".
func TestMemPeakSamplesOnceEvenWithoutATick(t *testing.T) {
	fakeMemUsed(t, 1000, 750)
	if got := startMemPeak(time.Hour).stopAndPeak(); got != 250 {
		t.Fatalf("peak = %d, want 250 from the start and stop samples alone", got)
	}
}

// Off Linux, and in a guest whose /proc/meminfo cannot be read, the peak is 0 -- which
// End omits, so the host reads "not measured" rather than "measured zero".
func TestMemPeakIsZeroWithoutAReadableMeminfo(t *testing.T) {
	prev := memInfoPath
	memInfoPath = filepath.Join(t.TempDir(), "absent")
	t.Cleanup(func() { memInfoPath = prev })
	if got := startMemPeak(time.Millisecond).stopAndPeak(); got != 0 {
		t.Fatalf("peak = %d, want 0", got)
	}
}

// The whole path: an Exec's End carries the peak, so the host needs no new channel.
func TestServeConnReportsTheGuestPeakOnEnd(t *testing.T) {
	fakeMemUsed(t, 1000, 300)
	a := newTestAgent(t)
	_, _, end, errMsg := drive(t, a, Request{Command: "true", CapBytes: 1 << 20}, nil)
	if errMsg != "" {
		t.Fatalf("agent error: %s", errMsg)
	}
	if end.GuestPeakKB != 700 {
		t.Fatalf("End.GuestPeakKB = %d, want 700", end.GuestPeakKB)
	}
}
