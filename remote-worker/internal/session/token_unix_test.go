//go:build unix

package session_test

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/session"
)

// Review #3: a FIFO is refused at the stat, before any open could block on it.
func TestTokenSourceRefusesAFIFO(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fifo")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	vars := map[string]string{"SANDBOX_TOKEN_FILE": path}
	noRead := func(string) ([]byte, error) { t.Error("opened a FIFO"); return nil, nil }
	_, err := session.TokenSource(func(k string) string { return vars[k] }, noRead)()
	if err == nil || err.Error() != "SANDBOX_TOKEN_FILE: "+path+" is not a regular file" {
		t.Errorf("err = %v, want the regular-file refusal", err)
	}
	_ = os.Remove(path)
}
