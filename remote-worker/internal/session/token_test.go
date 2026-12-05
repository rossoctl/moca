package session_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/session"
)

func TestTokenSourceFallsBackToEnvWhenNoFile(t *testing.T) {
	vars := map[string]string{}
	get := func(k string) string { return vars[k] }
	noFile := func(string) ([]byte, error) { t.Fatal("read a file with SANDBOX_TOKEN_FILE unset"); return nil, nil }

	if got, err := session.TokenSource(get, noFile)(); err != nil || got != "dev-token" {
		t.Errorf("unset: got %q, %v; want the dev-token default", got, err)
	}
	vars["SANDBOX_TOKEN"] = "shared"
	if got, err := session.TokenSource(get, noFile)(); err != nil || got != "shared" {
		t.Errorf("SANDBOX_TOKEN: got %q, %v; want shared", got, err)
	}
}

func TestTokenSourceRereadsTheFileOnEveryCall(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	vars := map[string]string{"SANDBOX_TOKEN_FILE": path, "SANDBOX_TOKEN": "ignored-when-a-file-is-named"}
	next := session.TokenSource(func(k string) string { return vars[k] }, os.ReadFile)

	if err := os.WriteFile(path, []byte("first\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := next(); err != nil || got != "first" {
		t.Fatalf("got %q, %v; want first (trailing newline trimmed)", got, err)
	}
	// The kubelet's in-place Secret refresh: the next dial must present the new token.
	if err := os.WriteFile(path, []byte("second"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := next(); err != nil || got != "second" {
		t.Fatalf("after rotation got %q, %v; want second", got, err)
	}
	// A missing or empty file is an error, never a silent fallback to SANDBOX_TOKEN.
	if err := os.WriteFile(path, []byte("  \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := next(); err == nil {
		t.Error("an empty token file must be an error")
	}
	os.Remove(path)
	if _, err := next(); err == nil {
		t.Error("a missing token file must be an error")
	}
}

// Review #3: the file is named by an absolute path.
func TestTokenSourceRefusesARelativePath(t *testing.T) {
	vars := map[string]string{"SANDBOX_TOKEN_FILE": "token"}
	_, err := session.TokenSource(func(k string) string { return vars[k] }, os.ReadFile)()
	if err == nil || err.Error() != `SANDBOX_TOKEN_FILE="token" must be an absolute path` {
		t.Fatalf("err = %v, want the absolute-path refusal", err)
	}
}

// Review #3: each read stats the path first: a directory or a file over 8 KiB is refused with a
// fixed error that never carries the contents, and readFile is never called.
func TestTokenSourceRefusesANonRegularOrLargeFile(t *testing.T) {
	dir := t.TempDir()
	big := filepath.Join(dir, "big")
	secret := strings.Repeat("s", 8193)
	if err := os.WriteFile(big, []byte(secret), 0o600); err != nil {
		t.Fatal(err)
	}
	exact := filepath.Join(dir, "exact")
	if err := os.WriteFile(exact, []byte(strings.Repeat("t", 8192)), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ path, want string }{
		{dir, "SANDBOX_TOKEN_FILE: " + dir + " is not a regular file"},
		{big, "SANDBOX_TOKEN_FILE: " + big + " is larger than 8192 bytes"},
	} {
		vars := map[string]string{"SANDBOX_TOKEN_FILE": tc.path}
		noRead := func(string) ([]byte, error) { t.Errorf("%s: read a refused file", tc.path); return nil, nil }
		_, err := session.TokenSource(func(k string) string { return vars[k] }, noRead)()
		if err == nil || err.Error() != tc.want {
			t.Errorf("err = %v, want %q", err, tc.want)
		}
	}
	vars := map[string]string{"SANDBOX_TOKEN_FILE": exact}
	if got, err := session.TokenSource(func(k string) string { return vars[k] }, os.ReadFile)(); err != nil || len(got) != 8192 {
		t.Errorf("an 8192-byte file: len %d, %v; want accepted", len(got), err)
	}
}

// A file that grows past the cap between the stat and the read is refused too.
func TestTokenSourceRefusesAReadPastTheCap(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(path, []byte("small"), 0o600); err != nil {
		t.Fatal(err)
	}
	vars := map[string]string{"SANDBOX_TOKEN_FILE": path}
	grown := func(string) ([]byte, error) { return []byte(strings.Repeat("s", 8193)), nil }
	_, err := session.TokenSource(func(k string) string { return vars[k] }, grown)()
	if err == nil || err.Error() != "SANDBOX_TOKEN_FILE: "+path+" is larger than 8192 bytes" {
		t.Errorf("err = %v, want the size refusal", err)
	}
}
