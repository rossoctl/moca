//go:build unix

package vmpool

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/shortdir"
)

// loadMarkRestore drives a REAL Firecracker Restore with a fake jailer that exits 0, an empty
// snapshot and a stubbed mkfs, as bindRestore does. onProbe answers the socket wait's one
// probe (the jailer has been spawned by then); snap false leaves the snapshot directory
// empty, so the restore fails at its first hardlink, before the jailer.
func loadMarkRestore(t *testing.T, snap bool, onProbe func(sock string) bool) error {
	t.Helper()
	base := shortdir.New(t, "fcmark", len("/firecracker/vm-99999999999999999999/root/run/firecracker.socket"))
	jailer := filepath.Join(base, "jailer")
	if err := os.WriteFile(jailer, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write fake jailer: %v", err)
	}
	dir := filepath.Join(base, "snap")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if snap {
		for _, name := range []string{fileVMState, fileMemory, fileKernel, fileRootfs, fileAgent} {
			if err := os.WriteFile(filepath.Join(dir, name), nil, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	prevMkfs, prevWait, prevProbe := mkfsExt4, apiSocketWait, socketProbe
	mkfsExt4 = func(context.Context, string) error { return nil }
	apiSocketWait = 0
	socketProbe = onProbe
	t.Cleanup(func() { mkfsExt4, apiSocketWait, socketProbe = prevMkfs, prevWait, prevProbe })
	lc, err := NewFirecrackerLauncher(FirecrackerOptions{
		JailerBin:      jailer,
		FirecrackerBin: filepath.Join(base, "firecracker"),
		ChrootBase:     base,
		SnapshotDir:    dir,
		UID:            os.Getuid(),
		GID:            os.Getgid(),
	})
	if err != nil {
		t.Fatalf("NewFirecrackerLauncher: %v", err)
	}
	vm, err := lc.Restore(context.Background(), RestoreRequest{
		ID: "vm-8", Key: "run-a", WorkspaceDir: t.TempDir(), GuestRAMBytes: 256 << 20,
	})
	if err == nil {
		_ = vm.Destroy()
		t.Fatal("Restore succeeded against a fake jailer")
	}
	return err
}

// A failed LoadSnapshot is the snapshot's own failure, marked ErrSnapshotLoad with
// Firecracker's fault message kept; nothing before it is.
func TestFirecrackerRestoreMarksOnlyTheSnapshotLoad(t *testing.T) {
	t.Run("load snapshot", func(t *testing.T) {
		var once sync.Once
		err := loadMarkRestore(t, true, func(sock string) bool {
			// The API socket comes up, as Firecracker's does, and refuses the load.
			once.Do(func() {
				ln, err := net.Listen("unix", sock)
				if err != nil {
					t.Fatalf("listen on %s: %v", sock, err)
				}
				srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = w.Write([]byte(`{"fault_message":"Load snapshot error: Snapshot file is invalid"}`))
				})}
				go func() { _ = srv.Serve(ln) }()
				t.Cleanup(func() { _ = srv.Close() })
			})
			return true
		})
		if !errors.Is(err, ErrSnapshotLoad) || !strings.Contains(err.Error(), "Snapshot file is invalid") {
			t.Fatalf("Restore = %v, want ErrSnapshotLoad with the fault message", err)
		}
	})
	t.Run("API socket never appears", func(t *testing.T) {
		err := loadMarkRestore(t, true, func(string) bool { return false })
		if !strings.Contains(err.Error(), "API socket never appeared") || errors.Is(err, ErrSnapshotLoad) {
			t.Fatalf("Restore = %v, want an unmarked socket-wait failure", err)
		}
	})
	t.Run("hardlink", func(t *testing.T) {
		err := loadMarkRestore(t, false, func(string) bool { return false })
		if !strings.Contains(err.Error(), "hardlink") || errors.Is(err, ErrSnapshotLoad) {
			t.Fatalf("Restore = %v, want an unmarked hardlink failure", err)
		}
	})
}
