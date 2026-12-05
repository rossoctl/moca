package session

import (
	"fmt"
	"strings"
)

// TokenSource returns how a worker gets its relay bearer token, called before every dial.
//
// With SANDBOX_TOKEN_FILE set, the token is that file's contents (surrounding whitespace trimmed),
// re-read on every dial and reconnect: a workload's attach token is a mounted Secret that the
// kubelet refreshes in place when the provisioner re-mints it (workload sandboxes spec §3.1).
// cmd/worker's rotateWhenIdle reconnects with the new one at an idle moment; the relay's close at the old
// token's exp is the backstop.
// Both workers use it: cmd/worker and cmd/microvm-worker (which re-reads only at each
// reconnect, with no idle-time rotation; template auto-install spec §4.2).
// Unset, it is SANDBOX_TOKEN (default "dev-token"), read once, exactly as before.
func TokenSource(get func(string) string, readFile func(string) ([]byte, error)) func() (string, error) {
	path := get("SANDBOX_TOKEN_FILE")
	if path == "" {
		token := get("SANDBOX_TOKEN")
		if token == "" {
			token = "dev-token"
		}
		return func() (string, error) { return token, nil }
	}
	return func() (string, error) {
		b, err := readFile(path)
		if err != nil {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %w", err)
		}
		token := strings.TrimSpace(string(b))
		if token == "" {
			return "", fmt.Errorf("SANDBOX_TOKEN_FILE: %s is empty", path)
		}
		return token, nil
	}
}
