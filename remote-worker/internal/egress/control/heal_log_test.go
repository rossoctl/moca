//go:build linux || darwin

package control

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// syncBuffer is a bytes.Buffer safe to share between the log package and the test.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	defer notifyChanged()
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// A heal that succeeds on its first redial must still say so. After `systemctl restart
// moca-egress` that is the usual case, and the line is the worker journal's only record that
// live VMs were re-registered -- the nested-m8i live run found the journal silent.
func TestHealLogsAFirstTryReconnect(t *testing.T) {
	buf := captureLog(t)

	dir := shortDir(t)
	ctlPath := filepath.Join(dir, "c.sock")
	h1 := newRecorder()
	h1.closeOnUnregister = true
	s1 := startServer(t, ctlPath, []int{os.Getuid()}, h1)
	c := NewClient(ctlPath)
	defer c.Close()

	_, _, f := vmListener(t, dir, "vm.sock")
	if err := c.Register(ctx(t), "vm-1", "run-a", nil, f); err != nil {
		t.Fatal(err)
	}
	recv(t, h1.regs)

	// The replacement server is up before the client notices the old one is gone, so the
	// first redial succeeds: failures stays 0.
	h2 := newRecorder()
	s1.Close()
	startServer(t, ctlPath, []int{os.Getuid()}, h2)
	testwait.Recv(t, h2.regs, "the automatic replay")

	waitFor(t, "a reconnect line after a first-try heal", func() bool {
		return strings.Contains(buf.String(), "replayed 1 registrations")
	})
	if !strings.Contains(buf.String(), "after 0 failed attempts") {
		t.Errorf("expected a first-try heal (0 failed attempts); log was:\n%s", buf.String())
	}
}
