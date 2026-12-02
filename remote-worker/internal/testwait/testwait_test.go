package testwait

import (
	"testing"
	"time"
)

// The report comes ten seconds before a long -timeout, and a tenth of a short one's: never
// at once, which is what a fixed ten seconds would do to a -timeout under it.
func TestMarginLeavesTimeForTheTestUnderAShortTimeout(t *testing.T) {
	for _, tc := range []struct{ left, want time.Duration }{
		{10 * time.Minute, 10 * time.Second},
		{100 * time.Second, 10 * time.Second},
		{8 * time.Second, 800 * time.Millisecond},
	} {
		if got := margin(tc.left); got != tc.want {
			t.Errorf("margin(%v) = %v, want %v", tc.left, got, tc.want)
		}
	}
}

// Without a -timeout there is nothing to report before: neither ever ends.
func TestNeitherEndsWithoutADeadline(t *testing.T) {
	ft := &noDeadline{T: t}
	select {
	case <-BeforeTimeout(ft):
		t.Fatal("BeforeTimeout closed without a deadline")
	case <-Context(ft).Done():
		t.Fatal("Context ended without a deadline")
	default:
	}
}

// noDeadline is a test run without -timeout.
type noDeadline struct{ *testing.T }

func (noDeadline) Deadline() (time.Time, bool) { return time.Time{}, false }
