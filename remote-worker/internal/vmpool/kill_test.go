package vmpool

import (
	"context"
	"testing"
)

// killingLauncher is the fake launcher with the groupKiller half: it counts KillAll calls,
// and reports n VMs killed.
type killingLauncher struct {
	*fakeLauncher
	kills chan struct{}
	n     int
}

func (l *killingLauncher) KillAll() int { l.kills <- struct{}{}; return l.n }

// TestKillReachesTheLauncherWithoutWaitingForAnExec pins Kill's contract for the self-fence: it
// asks the launcher to kill every VM it started, and returns while an Exec is still running in
// one of them. Close leaves a gated VM to the Exec holding the gate; Kill must not.
func TestKillReachesTheLauncherWithoutWaitingForAnExec(t *testing.T) {
	lc := &killingLauncher{fakeLauncher: newFakeLauncher(), kills: make(chan struct{}, 1), n: 3}
	running, release := make(chan struct{}), make(chan struct{})
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		close(running)
		<-release
		return Result{}, nil
	})
	p, _ := testPoolWith(t, lc)
	execDone := make(chan struct{})
	go func() {
		defer close(execDone)
		_, _ = p.Exec(context.Background(), "run-a", Exec{ReqID: 1, Command: "sleep", TimeoutS: 5}, &capturingSink{})
	}()
	<-running

	if got := p.Kill(); got != 3 {
		t.Fatalf("Kill = %d, want the launcher's 3", got)
	}
	select {
	case <-lc.kills:
	default:
		t.Fatal("Kill returned without calling the launcher's KillAll")
	}
	close(release)
	<-execDone
}

// TestKillIsANoOpForALauncherThatCannotKill: a launcher with no groupKiller (Cloud Hypervisor,
// which shared mode refuses) has nothing Kill can reach.
func TestKillIsANoOpForALauncherThatCannotKill(t *testing.T) {
	p, _, _ := testPool(t)
	if got := p.Kill(); got != 0 {
		t.Fatalf("Kill = %d, want 0", got)
	}
}

// TestLiveGroupsKillsEveryGroupStillLive: killAll signals each group added and not yet
// removed, and nothing else.
func TestLiveGroupsKillsEveryGroupStillLive(t *testing.T) {
	var killed []int
	g := newLiveGroups(func(pid int) error { killed = append(killed, pid); return nil })
	for _, pid := range []int{10, 11, 12} {
		if !g.add(pid) {
			t.Fatalf("add(%d) refused before any killAll", pid)
		}
	}
	g.remove(11)
	if n := g.killAll(); n != 2 {
		t.Fatalf("killAll = %d, want 2", n)
	}
	if len(killed) != 2 || !(killed[0] == 10 && killed[1] == 12 || killed[0] == 12 && killed[1] == 10) {
		t.Fatalf("killed %v, want 10 and 12", killed)
	}
}

// TestLiveGroupsRefusesAGroupAfterKillAll: once killAll ran, a jailer started after it (a
// restore that was past its fence check) is refused, so its caller kills it; no VM can start
// writing after the fence.
func TestLiveGroupsRefusesAGroupAfterKillAll(t *testing.T) {
	g := newLiveGroups(func(int) error { return nil })
	g.killAll()
	if g.add(20) {
		t.Fatal("add after killAll accepted a new group")
	}
	if n := g.killAll(); n != 0 {
		t.Fatalf("a refused group was recorded: killAll = %d", n)
	}
}
