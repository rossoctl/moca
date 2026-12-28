package vmpool

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// MovedMarkPrefix names the mark deploy/sbx/migrate-workspaces.sh --back leaves in the workspace
// root a key left (host failover plan 5, Task 9 review S1): WorkspaceRoot/.moved-<key>, holding
// the time of the move in whole seconds. An undo moves a migrated key's workspace from this
// worker's root back to the old worker's, but a token minted for the key on this worker before the
// undo still routes here for its whole life; without the mark, its next Exec would re-create an
// empty workspace here and run in it. The name starts with a dot, so no key resolves to it.
const MovedMarkPrefix = ".moved-"

// CapabilityMovedMarksV1 is the reserved Hello capability of a worker that honours the marks
// (final review I5): every vmpool worker of this release advertises it (HelloCapabilities), and the
// control plane starts an undo only onto a target whose presence record lists it, since an older
// worker would re-create an empty workspace for a stale token's Exec there. The control plane
// matches this exact string (packages/control-plane, MOVED_MARKS_CAPABILITY).
const CapabilityMovedMarksV1 = "sbx:moved-marks-v1"

// MovedMarkLife is how long a mark refuses its key: the longest token life the control plane
// issues (SH_SANDBOX_TOKEN_TTL_SECONDS is at most 3600 s) and 120 s of leeway for clock skew
// between it and this host. A fixed bound, so a shorter configured life costs only a longer wait.
const MovedMarkLife = 3600*time.Second + 120*time.Second

// movedAt reads root/.moved-<key>: when the key was moved out, and whether a mark is there. A mark
// whose content is not a time is aged by its own mtime (fail closed: it still refuses while young).
func movedAt(root, key string) (time.Time, bool) {
	path := filepath.Join(root, MovedMarkPrefix+key)
	b, err := os.ReadFile(path)
	if err != nil {
		return time.Time{}, false
	}
	if s, perr := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); perr == nil && s > 0 {
		return time.Unix(s, 0), true
	}
	fi, err := os.Stat(path)
	if err != nil {
		return time.Time{}, false
	}
	return fi.ModTime(), true
}

// movedRefusal is the refusal of key while it was moved out of this root within MovedMarkLife
// (RefuseMoved, worker_stopping: on the wire, which the relay maps to a retryable status: the client
// mints again, and the new token names the worker the key moved to), nil otherwise. A key with a run
// in this process is not looked up: a moved key has none here (the undo drained and restarted this
// worker), so the mark costs one stat on a cold path only. Not counted: the caller counts an Exec's.
func (p *pool) movedRefusal(key string) *RefusalError {
	p.mu.Lock()
	_, live := p.runs[key]
	p.mu.Unlock()
	if live {
		return nil
	}
	at, ok := movedAt(p.cfg.WorkspaceRoot, key)
	if !ok || p.clk.Now().Sub(at) >= MovedMarkLife {
		return nil
	}
	return refusal(RefuseMoved,
		"workspace moved: workspace_key %q was moved out of this worker's root at %s (a migration's undo): "+
			"mint a new token, which names the worker it moved to", key, at.UTC().Format(time.RFC3339))
}

// refuseMoved is ExecPhased's: movedRefusal, counted as an Exec refusal.
func (p *pool) refuseMoved(key string) error {
	if re := p.movedRefusal(key); re != nil {
		return p.countRefusal(re)
	}
	return nil
}

// dropExpiredMark removes root/<name>, a moved mark, once it is older than MovedMarkLife (the
// startup sweep's); it reports whether it did.
func dropExpiredMark(root, name string, now time.Time) bool {
	key := strings.TrimPrefix(name, MovedMarkPrefix)
	at, ok := movedAt(root, key)
	if !ok || now.Sub(at) < MovedMarkLife {
		return false
	}
	return os.Remove(filepath.Join(root, name)) == nil
}
