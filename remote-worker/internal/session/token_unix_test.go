//go:build unix

package session_test

import (
	"path/filepath"
	"syscall"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// Review #3, #1155: the checks are on the opened file, and the open never blocks: a FIFO with no
// writer (which a plain open would wait on forever) is refused at once as not a regular file.
func TestTokenSourceRefusesAFIFOWithoutBlocking(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fifo")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	vars := map[string]string{"SANDBOX_TOKEN_FILE": path}
	done := make(chan error, 1)
	go func() {
		_, err := session.TokenSource(func(k string) string { return vars[k] })()
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || err.Error() != "SANDBOX_TOKEN_FILE: "+path+" is not a regular file" {
			t.Errorf("err = %v, want the regular-file refusal", err)
		}
	case <-testwait.BeforeTimeout(t):
		t.Fatal("the read blocked on a FIFO")
	}
}
