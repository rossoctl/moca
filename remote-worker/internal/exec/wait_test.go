package exec_test

import (
	"context"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// beforeTimeout is testwait.Context: a Run that only a defect leaves running is aborted by it,
// so the test reports that defect rather than the timeout's panic.
func beforeTimeout(t *testing.T) context.Context {
	return testwait.Context(t)
}

// giveUp is testwait.BeforeTimeout, for a wait that selects on a channel.
func giveUp(t *testing.T) <-chan struct{} {
	return testwait.BeforeTimeout(t)
}
