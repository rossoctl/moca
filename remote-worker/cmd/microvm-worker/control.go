package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// The control socket is the template host agent's one call into the worker (template
// auto-install spec §7.3): before it stops the worker to install a template, it asks
// POST /drain-if-idle over the unix socket SH_CONTROL_SOCKET names
// (/run/sbx/workers/<id>/control.sock, mode 0600, under a RuntimeDirectory only root can open).
// Unset -- every install until the host agent's step sets it -- there is no listener at all.
//
// The wire, which the agent parses from bash:
//
//	curl -fsS --max-time 5 --unix-socket "/run/sbx/workers/$w/control.sock" \
//	  -X POST http://localhost/drain-if-idle
//
// answers 200, application/json, one line: {"drained":true}, or
// {"drained":false,"inFlight":<int>,"leaseVMs":<int>} with both counts always present. No
// answer at all is treated as busy by the agent.

// controlSocketEnv names the control socket. Opt-in: not derived from SANDBOX_ID.
const controlSocketEnv = "SH_CONTROL_SOCKET"

// controlSocketPath is SH_CONTROL_SOCKET: "" when unset; an error for a value that is not an
// absolute path ending in .sock (the worker's posture for RELAY_TLS: a value the operator meant
// and that cannot be honoured stops the unit).
func controlSocketPath(get func(string) string) (string, error) {
	v := get(controlSocketEnv)
	if v == "" {
		return "", nil
	}
	if !filepath.IsAbs(v) || !strings.HasSuffix(v, ".sock") {
		return "", fmt.Errorf("%s=%q must be an absolute path ending in .sock", controlSocketEnv, v)
	}
	return filepath.Clean(v), nil
}

// listenControl binds path. The parent must exist, be a real directory (not a symlink), be
// owned by root or the worker's euid, and have no group/other bits, so nothing but its owner
// can reach the socket in the instant between bind and chmod. A socket already there is a
// crashed run's and is removed first -- unless something still answers on it; anything else
// there is refused, never deleted. The socket is chmod 0600.
func listenControl(path string) (net.Listener, error) {
	parent := filepath.Dir(path)
	fi, err := os.Lstat(parent)
	if err != nil {
		return nil, fmt.Errorf("control socket directory: %w", err)
	}
	if err := checkControlDir(parent, fi, os.Geteuid()); err != nil {
		return nil, err
	}
	switch old, err := os.Lstat(path); {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return nil, fmt.Errorf("control socket %s: %w", path, err)
	case old.Mode()&os.ModeSocket == 0:
		return nil, fmt.Errorf("control socket %s exists and is not a socket (%v); refusing to replace it", path, old.Mode().Type())
	default:
		if c, dErr := net.DialTimeout("unix", path, time.Second); dErr == nil {
			_ = c.Close()
			return nil, fmt.Errorf("control socket %s is served by another process", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, fmt.Errorf("remove stale control socket %s: %w", path, err)
		}
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, fmt.Errorf("control socket: %w", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = l.Close()
		return nil, fmt.Errorf("control socket %s: %w", path, err)
	}
	return l, nil
}

// drainWire is the busy answer's wire shape: both counts, no omitempty, so the agent always
// finds them. The drained answer is drainedWire, with no counts at all.
type drainWire struct {
	Drained  bool `json:"drained"`
	InFlight int  `json:"inFlight"`
	LeaseVMs int  `json:"leaseVMs"`
}

type drainedWire struct {
	Drained bool `json:"drained"`
}

// controlMux serves POST /drain-if-idle only: any other method is 405 with Allow: POST, any
// other path 404.
func controlMux(drain func() vmpool.DrainAnswer) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/drain-if-idle", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		a := drain()
		var out any = drainWire{Drained: false, InFlight: a.InFlight, LeaseVMs: a.LeaseVMs}
		if a.Drained {
			out = drainedWire{Drained: true}
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(out); err != nil {
			log.Printf("microvm-worker: control socket: encode failed: %v", err)
		}
	})
	return mux
}

// checkControlDir is listenControl's check of the socket's parent, fi from Lstat: a directory,
// not a symlink, owned by root or euid, mode with no group/other bits.
func checkControlDir(parent string, fi fs.FileInfo, euid int) error {
	if fi.Mode()&fs.ModeSymlink != 0 {
		return fmt.Errorf("control socket directory %s is a symlink; refusing it", parent)
	}
	if !fi.IsDir() {
		return fmt.Errorf("control socket directory %s is not a directory", parent)
	}
	uid, ok := fileOwner(fi)
	if !ok {
		return fmt.Errorf("control socket directory %s: owner unknown on this platform", parent)
	}
	if uid != 0 && uid != euid {
		return fmt.Errorf("control socket directory %s is owned by uid %d; it must be root's or this worker's (uid %d)", parent, uid, euid)
	}
	if perm := fi.Mode().Perm(); perm&0o077 != 0 {
		return fmt.Errorf("control socket directory %s has mode %04o; it must be open to its owner only (0700)", parent, perm)
	}
	return nil
}

// controlServer is the control socket's server. Every phase has a deadline, so a client that
// connects and stalls (or never reads its answer) cannot pin a connection: the one caller,
// curl --max-time 5, needs well under these.
func controlServer(drain func() vmpool.DrainAnswer) *http.Server {
	return &http.Server{
		Handler:           controlMux(drain),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       5 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       10 * time.Second,
	}
}

// serveControl listens on path and serves controlMux over it until the returned stop is called,
// which closes the server and removes the socket file.
func serveControl(path string, drain func() vmpool.DrainAnswer) (stop func(), err error) {
	l, err := listenControl(path)
	if err != nil {
		return nil, err
	}
	srv := controlServer(drain)
	go func() {
		if err := srv.Serve(l); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("microvm-worker: control socket %s: %v", path, err)
		}
	}()
	log.Printf("microvm-worker: control socket listening on %s", path)
	return func() {
		_ = srv.Close()
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			log.Printf("microvm-worker: remove control socket %s: %v", path, err)
		}
	}, nil
}
