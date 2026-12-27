package vmpool

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// writeMark leaves root/.moved-<key> as deploy/sbx/migrate-workspaces.sh --back does: the time in
// whole seconds and a newline.
func writeMark(t *testing.T, root, key string, at time.Time) string {
	t.Helper()
	path := filepath.Join(root, MovedMarkPrefix+key)
	if err := os.WriteFile(path, []byte(strconv.FormatInt(at.Unix(), 10)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// Host failover plan 5 (Task 9 review S1): a key an undo moved out of this root is refused,
// retryably, while its mark is younger than a token's longest life, so a token minted before the
// undo cannot make this worker re-create an empty workspace for it; once the mark is older, the
// key is served again.
func TestExecRefusesAKeyMovedOutWhileItsMarkIsYoung(t *testing.T) {
	p, _, clk := testPool(t)
	root := p.(*pool).cfg.WorkspaceRoot
	writeMark(t, root, "run-a", clk.Now().Add(-time.Minute))

	_, err := p.Exec(context.Background(), "run-a", Exec{Command: "true"}, &capturingSink{})
	if ReasonOf(err) != RefuseMoved {
		t.Fatalf("Exec of a moved key: err = %v, want a %s refusal", err, RefuseMoved)
	}
	if _, statErr := os.Stat(filepath.Join(root, "run-a")); !os.IsNotExist(statErr) {
		t.Fatal("the refused Exec created the workspace")
	}
	if n := p.Stats().Refusals[RefuseMoved]; n != 1 {
		t.Fatalf("Refusals[%s] = %d, want 1", RefuseMoved, n)
	}
	if got := wireError(err).Error(); !strings.HasPrefix(got, "worker_stopping: workspace moved: ") {
		t.Fatalf("wire string %q, want the retryable worker_stopping: prefix and workspace moved", got)
	}
	// Another key is not refused.
	if _, err := p.Exec(context.Background(), "run-b", Exec{Command: "true"}, &capturingSink{}); err != nil {
		t.Fatalf("Exec of an unmarked key: %v", err)
	}

	clk.Advance(MovedMarkLife)
	if _, err := p.Exec(context.Background(), "run-a", Exec{Command: "true"}, &capturingSink{}); err != nil {
		t.Fatalf("Exec once the mark is older than MovedMarkLife: %v", err)
	}
}

// A mark whose content is not a time is judged by its own mtime, so it still refuses while young.
func TestAMalformedMarkIsAgedByItsMtime(t *testing.T) {
	p, _, clk := testPool(t)
	root := p.(*pool).cfg.WorkspaceRoot
	path := filepath.Join(root, MovedMarkPrefix+"run-a")
	if err := os.WriteFile(path, []byte("not a time\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, clk.Now(), clk.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Exec(context.Background(), "run-a", Exec{Command: "true"}, &capturingSink{}); ReasonOf(err) != RefuseMoved {
		t.Fatalf("Exec with a malformed young mark: err = %v, want %s", err, RefuseMoved)
	}
}

// MovedMarkLife covers the longest token life the control plane issues (SH_SANDBOX_TOKEN_TTL_SECONDS,
// at most 3600 s) and a leeway.
func TestMovedMarkLifeCoversTheLongestTokenLife(t *testing.T) {
	if MovedMarkLife != 3720*time.Second {
		t.Fatalf("MovedMarkLife = %s, want 3600 s + 120 s", MovedMarkLife)
	}
}

// The startup sweep drops a mark older than MovedMarkLife and keeps a younger one.
func TestStartupSweepDropsAnExpiredMovedMark(t *testing.T) {
	root := t.TempDir()
	old := writeMark(t, root, "run-old", startupClockNow.Add(-MovedMarkLife-time.Second))
	young := writeMark(t, root, "run-young", startupClockNow.Add(-time.Second))
	startupPool(t, root)
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatalf("an expired mark was kept: %v", err)
	}
	if _, err := os.Stat(young); err != nil {
		t.Fatalf("a young mark was dropped: %v", err)
	}
}

// A lease-control op that writes the key's state (set_mode saves .lease-state/<key>.json even with no
// run) is refused the same, retryably, while the mark is young (Task 9 review follow-up): a stale
// token's set_mode must not leave a state file in this root, which would make a later roll-forward
// of the key a conflict. Once the mark is older, it is applied.
func TestSetModeRefusesAKeyMovedOutWhileItsMarkIsYoung(t *testing.T) {
	p, _, clk := testPool(t)
	root := p.(*pool).cfg.WorkspaceRoot
	writeMark(t, root, "run-a", clk.Now().Add(-time.Minute))
	state := filepath.Join(root, ".lease-state", "run-a.json")

	_, err := p.SetMode("run-a", ModePerExec, 2)
	if ReasonOf(err) != RefuseMoved {
		t.Fatalf("SetMode of a moved key: err = %v, want a %s refusal", err, RefuseMoved)
	}
	if got := wireError(err).Error(); !strings.HasPrefix(got, "worker_stopping: workspace moved: ") {
		t.Fatalf("wire string %q, want the retryable worker_stopping: prefix", got)
	}
	if _, statErr := os.Stat(state); !os.IsNotExist(statErr) {
		t.Fatalf("the refused SetMode wrote %s", state)
	}
	if n := p.Stats().Refusals[RefuseMoved]; n != 0 {
		t.Fatalf("Refusals[%s] = %d after a SetMode, want 0 (refusal counts are Exec errors)", RefuseMoved, n)
	}

	clk.Advance(MovedMarkLife)
	if _, err := p.SetMode("run-a", ModePerExec, 2); err != nil {
		t.Fatalf("SetMode once the mark is older than MovedMarkLife: %v", err)
	}
	if _, statErr := os.Stat(state); statErr != nil {
		t.Fatalf("SetMode after the mark expired wrote no state: %v", statErr)
	}
}
