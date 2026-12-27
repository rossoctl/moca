package vmpool

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// startupSweep frees what a previous worker process left under WorkspaceRoot (#338): a
// restarted worker starts with an empty runs map, so its idle sweep never reaches a
// directory it does not know about, and on a host with no janitor (deploy/microvm) those
// workspaces stayed on disk for good. New calls it once, before anything is served (Adopt
// does, in shared mode).
//
// The rule is the host janitor's for an UNKNOWN directory (deploy/sbx/janitor.sh): an
// entry named as a workspace key, owned by no run here, whose newest mtime -- the
// directory's own or its workspace.img's -- is older than WorkspaceIdle. No live session
// can be that stale: this pool's own idle reclaim would have freed it by now. Anything
// checkKey refuses (.lease-state, a storage probe's .probe-<host>, _probe, a stray file
// name) is left alone, and so is a younger directory: it may belong to a session that is
// between turns, and its next Exec re-adopts it as before. So is a plain file, even one
// named as a key and old: the janitor leaves every non-directory alone, and no workspace is
// ever a plain file.
//
// The entry must also be WORKSPACE-SHAPED for the configured VMM (#1125): the name and age
// alone would take ordinary directories from a mistyped or shared root (/srv, a home
// directory), since checkKey accepts most directory names. What the worker itself leaves
// in a workspace directory is the shape (workspaceShape): on Firecracker the run's
// workspace.img drive; on Cloud Hypervisor, whose directory is the guest's /workspace
// itself and so holds nothing of the worker's own, the ownership Restore gives it
// (VirtiofsdUID:VirtiofsdGID). Anything else is left alone, and the old ones it leaves are
// logged once, in one line; each directory it detaches is logged by path.
//
// Tombstones (.reclaiming-*) are removed whatever their age: at startup none is this
// process's, so each one is a previous process's detachment it never finished deleting. A
// migration's moved mark (.moved-<key>, moved.go) is removed once older than MovedMarkLife.
//
// The decision and the rename happen under p.mu; the recursive delete runs on the reclaim
// goroutine (doReclaim), so a host full of old 2 GiB images does not delay the first
// Exec. A symlink named as a key is detached and removed as the link itself: the rename
// moves the link, and RemoveAll unlinks it without following it, so its target survives
// (the same path Release and the idle sweep take). Its age is the link's own, never the
// target's; its shape is the target's, so a link to an ordinary directory is kept.
//
// It returns how many directories it detached and how many tombstones it queued, which
// New logs.
func (p *pool) startupSweep() (swept, tombs int) {
	root := filepath.Clean(p.cfg.WorkspaceRoot)
	ents, err := os.ReadDir(root)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("vmpool: startup sweep: read %s: %v", root, err)
		}
		return 0, 0
	}
	now := p.clk.Now()
	shaped, shape := p.workspaceShape()
	var b reclaimBatch
	var detached, unshaped []string
	p.mu.Lock()
	for _, e := range ents {
		name := e.Name()
		path := filepath.Join(root, name)
		if strings.HasPrefix(name, tombstonePrefix) {
			b.dirs = append(b.dirs, path)
			tombs++
			continue
		}
		if strings.HasPrefix(name, MovedMarkPrefix) {
			// A migration's undo's mark (moved.go): dropped once no token can still name its key.
			if dropExpiredMark(root, name, now) {
				log.Printf("vmpool: startup sweep: removed the expired moved mark %s", path)
			}
			continue
		}
		if checkKey(name) != nil {
			continue
		}
		if _, live := p.runs[name]; live {
			continue
		}
		newest, ok := newestWorkspaceMtime(path)
		if !ok || now.Sub(newest) < p.cfg.WorkspaceIdle {
			continue
		}
		if shaped == nil || !shaped(path) {
			unshaped = append(unshaped, name)
			continue
		}
		tomb, err := detachWorkspace(path)
		if err != nil {
			log.Printf("vmpool: startup sweep: detach %s: %v; kept", path, err)
			continue
		}
		if tomb == "" {
			continue
		}
		b.dirs = append(b.dirs, tomb)
		detached = append(detached, path)
		swept++
		// As the idle sweep does: the key's mode and epoch outlive its workspace.
		retireLeaseState(p.cfg.WorkspaceRoot, name, loadLeaseStateIfAny(p.cfg.WorkspaceRoot, name))
	}
	left := p.enqueueReclaimLocked(b)
	p.mu.Unlock()
	for _, path := range detached {
		log.Printf("vmpool: startup sweep: detached %s (no run owns it, idle past %s, shape: %s); removal queued",
			path, p.cfg.WorkspaceIdle, shape)
	}
	if len(unshaped) > 0 {
		log.Printf("vmpool: startup sweep: left %d director(ies) under %s alone, idle past %s but not workspace-shaped (want %s): %s",
			len(unshaped), root, p.cfg.WorkspaceIdle, shape, sampleNames(unshaped, 10))
	}
	p.doReclaim(left)
	return swept, tombs
}

// sweepAtStart is the startup sweep with New's log line, run by New, or by Adopt in shared
// mode.
func (p *pool) sweepAtStart() {
	if swept, tombs := p.startupSweep(); swept > 0 || tombs > 0 {
		log.Printf("vmpool: startup sweep: %d unknown workspace(s) idle past %s and %d tombstone(s) queued for removal",
			swept, p.cfg.WorkspaceIdle, tombs)
	}
}

// workspaceOwnerer is implemented by a launcher whose workspace directories are recognized
// by their owner: Cloud Hypervisor's Restore chowns each one to virtiofsd's uid:gid
// (chvPrepareVirtiofsdOwnership), which validate() requires to be non-root.
type workspaceOwnerer interface {
	workspaceOwner() (uid, gid int)
}

// workspaceShape returns how the startup sweep recognizes a directory the worker made for
// a run, and that rule in words for the log; a nil check means no shape is known for this
// VMM, and the sweep then detaches nothing. The path may be a symlink: the shape is judged
// through it, at the directory it names.
//
//   - Firecracker: a regular file workspace.img (not a symlink), the run's drive, which
//     Restore creates in WorkspaceDir before any VM of the run starts
//     (launcher_firecracker.go, ensureWorkspaceImage).
//   - Cloud Hypervisor: a directory owned by VirtiofsdUID:VirtiofsdGID, which Restore sets
//     on every restore (launcher_chv.go, chvPrepareOwnership). The directory is shared
//     whole as the guest's /workspace, so no worker-owned file can live in it.
//
// A directory the worker created whose first restore failed before that point has neither
// shape and is kept: it is empty, or nearly so.
func (p *pool) workspaceShape() (check func(path string) bool, rule string) {
	switch p.cfg.VMM {
	case Firecracker:
		return func(path string) bool {
			fi, err := os.Lstat(filepath.Join(path, "workspace.img"))
			return err == nil && fi.Mode().IsRegular()
		}, "a regular workspace.img"
	case CloudHypervisor:
		o, ok := p.lc.(workspaceOwnerer)
		if !ok {
			return nil, "no workspace shape known for this launcher"
		}
		uid, gid := o.workspaceOwner()
		return func(path string) bool {
			u, g, mode, err := statOwnerMode(path)
			return err == nil && mode.IsDir() && int(u) == uid && int(g) == gid
		}, fmt.Sprintf("a directory owned by %d:%d", uid, gid)
	default:
		return nil, fmt.Sprintf("no workspace shape known for VMM %q", p.cfg.VMM)
	}
}

// sampleNames is names joined for one log line, the first max of them and a count of the rest.
func sampleNames(names []string, max int) string {
	if len(names) <= max {
		return strings.Join(names, ", ")
	}
	return fmt.Sprintf("%s and %d more", strings.Join(names[:max], ", "), len(names)-max)
}

// newestWorkspaceMtime is the age the startup sweep judges a workspace by: the later of
// the directory's mtime and its workspace.img's (the guest's writes land in the image, so
// the directory's own mtime alone would make a busy session look idle). A symlink is
// judged by the link's own mtime, never by anything it points at. ok is false when the
// entry cannot be read, or is a plain file, and either keeps it.
func newestWorkspaceMtime(path string) (time.Time, bool) {
	fi, err := os.Lstat(path)
	if err != nil {
		return time.Time{}, false
	}
	newest := fi.ModTime()
	if fi.Mode()&os.ModeSymlink != 0 {
		return newest, true
	}
	if !fi.IsDir() {
		return time.Time{}, false
	}
	if img, err := os.Lstat(filepath.Join(path, "workspace.img")); err == nil && img.ModTime().After(newest) {
		newest = img.ModTime()
	}
	return newest, true
}
