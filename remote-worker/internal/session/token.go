package session

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// maxTokenFileBytes caps SANDBOX_TOKEN_FILE: a relay token is a few hundred bytes of JWT.
const maxTokenFileBytes = 8192

// TokenSource returns how a worker gets its relay bearer token, called before every dial.
//
// With SANDBOX_TOKEN_FILE set, the token is that file's contents (surrounding whitespace trimmed),
// re-read on every dial and reconnect: a workload's attach token is a mounted Secret that the
// kubelet refreshes in place when the provisioner re-mints it (workload sandboxes spec §3.1).
// cmd/worker's rotateWhenIdle reconnects with the new one at an idle moment; the relay's close at the old
// token's exp is the backstop.
// Both workers use it: cmd/worker and cmd/microvm-worker (which re-reads only at each
// reconnect, with no idle-time rotation; template auto-install spec §4.2).
// The path must be absolute, and every read opens it (following symlinks, as a kubelet Secret
// mount's ..data link needs) without blocking, then checks the opened file, so a path swapped in
// between cannot change what is read: anything but a regular file of at most 8192 bytes -- a
// FIFO, a directory, a larger file -- is refused with a fixed error that never carries the
// contents. Every refusal is an error from the returned func: fatal at boot,
// logged and retried at a reconnect, as an unreadable file is.
// Unset, it is SANDBOX_TOKEN (default "dev-token"), read once, exactly as before.
func TokenSource(get func(string) string) func() (string, error) {
	path := get("SANDBOX_TOKEN_FILE")
	if path == "" {
		token := get("SANDBOX_TOKEN")
		if token == "" {
			token = "dev-token"
		}
		return func() (string, error) { return token, nil }
	}
	if !filepath.IsAbs(path) {
		err := fmt.Errorf("SANDBOX_TOKEN_FILE=%q must be an absolute path", path)
		return func() (string, error) { return "", err }
	}
	return func() (string, error) {
		// O_NONBLOCK: an open of a FIFO with no writer returns at once rather than blocking; a
		// regular file ignores it.
		f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %w", err)
		}
		defer f.Close()
		fi, err := f.Stat()
		if err != nil {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %w", err)
		}
		if !fi.Mode().IsRegular() {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %s is not a regular file", path)
		}
		if fi.Size() > maxTokenFileBytes {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %s is larger than %d bytes", path, maxTokenFileBytes)
		}
		b, err := io.ReadAll(io.LimitReader(f, maxTokenFileBytes+1))
		if err != nil {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %w", err)
		}
		if len(b) > maxTokenFileBytes {
			// The same file grew past the cap after the stat.
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %s is larger than %d bytes", path, maxTokenFileBytes)
		}
		token := strings.TrimSpace(string(b))
		if token == "" {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %s is empty", path)
		}
		return token, nil
	}
}
