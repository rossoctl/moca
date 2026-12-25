package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/shortdir"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// postDrain sends the host agent's call to mux and returns the recorder.
func postDrain(mux http.Handler, method, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(method, "http://localhost"+path, nil))
	return rec
}

func TestControlMuxAnswersDrainedExactly(t *testing.T) {
	rec := postDrain(controlMux(func() vmpool.DrainAnswer { return vmpool.DrainAnswer{Drained: true} }, nil),
		http.MethodPost, "/drain-if-idle")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q", ct)
	}
	if got := rec.Body.String(); got != `{"drained":true}`+"\n" {
		t.Errorf("body = %q", got)
	}
}

func TestControlMuxAnswersBusyWithBothCounts(t *testing.T) {
	rec := postDrain(controlMux(func() vmpool.DrainAnswer { return vmpool.DrainAnswer{LeaseVMs: 1} }, nil),
		http.MethodPost, "/drain-if-idle")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	// Both counts always present when false, a zero included.
	if got := rec.Body.String(); got != `{"drained":false,"inFlight":0,"leaseVMs":1}`+"\n" {
		t.Errorf("body = %q", got)
	}
}

func TestControlMuxRefusesOtherMethodsAndPaths(t *testing.T) {
	called := false
	mux := controlMux(func() vmpool.DrainAnswer { called = true; return vmpool.DrainAnswer{Drained: true} }, nil)
	rec := postDrain(mux, http.MethodGet, "/drain-if-idle")
	if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != "POST" {
		t.Errorf("GET: status %d Allow %q, want 405 Allow: POST", rec.Code, rec.Header().Get("Allow"))
	}
	if rec := postDrain(mux, http.MethodPost, "/x"); rec.Code != http.StatusNotFound {
		t.Errorf("POST /x: status %d, want 404", rec.Code)
	}
	if called {
		t.Error("drain called for a refused request")
	}
}

func TestControlSocketPathIsOptIn(t *testing.T) {
	for _, tc := range []struct {
		val, want string
		wantErr   bool
	}{
		{"", "", false},
		{"/run/sbx/workers/w1/control.sock", "/run/sbx/workers/w1/control.sock", false},
		{"rel.sock", "", true},
		{"/a/b", "", true},
	} {
		got, err := controlSocketPath(func(k string) string {
			if k == "SH_CONTROL_SOCKET" {
				return tc.val
			}
			return ""
		})
		if got != tc.want || (err != nil) != tc.wantErr {
			t.Errorf("SH_CONTROL_SOCKET=%q: got %q, %v; want %q, error %v", tc.val, got, err, tc.want, tc.wantErr)
		}
	}
}

// unixClient is an http.Client that dials path whatever the URL's host, as curl --unix-socket does.
func unixClient(path string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		},
	}}
}

func TestListenControlBindsA0600Socket(t *testing.T) {
	dir := shortdir.New(t, "ctl", len("/control.sock"))
	path := filepath.Join(dir, "control.sock")
	l, err := listenControl(path)
	if err != nil {
		t.Fatalf("listenControl: %v", err)
	}
	srv := &http.Server{Handler: controlMux(func() vmpool.DrainAnswer { return vmpool.DrainAnswer{Drained: true} }, nil)}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })

	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode()&os.ModeSocket == 0 || fi.Mode().Perm() != 0o600 {
		t.Errorf("socket mode = %v, want a socket with 0600", fi.Mode())
	}
	resp, err := unixClient(path).Post("http://localhost/drain-if-idle", "", nil)
	if err != nil {
		t.Fatalf("POST over the socket: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != `{"drained":true}`+"\n" {
		t.Errorf("answer = %d %q", resp.StatusCode, body)
	}
}

// Review Focus 5: a crashed run's socket is replaced; a regular file is never deleted.
func TestListenControlReplacesAStaleSocketOnly(t *testing.T) {
	dir := shortdir.New(t, "ctl", len("/control.sock"))
	path := filepath.Join(dir, "control.sock")

	// A crashed worker's socket: bound, then its process gone, the file left behind.
	stale, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	stale.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = stale.Close()
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("the stale socket file is gone before the test: %v", err)
	}
	l, err := listenControl(path)
	if err != nil {
		t.Fatalf("listenControl over a stale socket: %v", err)
	}
	_ = l.Close()

	if err := os.WriteFile(path, []byte("not a socket"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := listenControl(path); err == nil {
		t.Fatal("listenControl replaced a regular file")
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "not a socket" {
		t.Errorf("the regular file after a refusal: %q, %v", b, err)
	}
}

func TestListenControlRefusesAnOpenParent(t *testing.T) {
	dir := shortdir.New(t, "ctl", len("/missing/control.sock"))
	open := filepath.Join(dir, "open")
	if err := os.Mkdir(open, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(open, 0o755); err != nil {
		t.Fatal(err)
	}
	_, err := listenControl(filepath.Join(open, "control.sock"))
	if err == nil || !strings.Contains(err.Error(), "0755") {
		t.Fatalf("err = %v, want a refusal naming the mode 0755", err)
	}
	if _, err := listenControl(filepath.Join(dir, "missing", "control.sock")); err == nil {
		t.Error("a missing parent must be an error")
	}
}

// Review #2: a client that connects and stalls must not hold the server's connection open forever.
func TestControlServerHasTimeouts(t *testing.T) {
	srv := controlServer(func() vmpool.DrainAnswer { return vmpool.DrainAnswer{Drained: true} }, nil)
	if srv.ReadHeaderTimeout != 5*time.Second || srv.ReadTimeout != 5*time.Second ||
		srv.WriteTimeout != 10*time.Second || srv.IdleTimeout != 10*time.Second {
		t.Errorf("timeouts: header %v read %v write %v idle %v, want 5s/5s/10s/10s",
			srv.ReadHeaderTimeout, srv.ReadTimeout, srv.WriteTimeout, srv.IdleTimeout)
	}
}
