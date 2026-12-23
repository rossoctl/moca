package vmpool

import (
	"errors"
	"sync"
)

// groupKiller is the launcher half of Pool.Kill: SIGKILL every VM process the launcher has
// started and not yet killed, without waiting for any of them, and refuse any it starts
// after. It returns how many it signalled. The Firecracker launcher implements it; Cloud
// Hypervisor does not, and shared mode, the only caller's, refuses that VMM.
type groupKiller interface{ KillAll() int }

// Kill implements Pool. It is the self-fence's first step (spec §6.3): every VM stops writing
// before the worker exits, including a lease VM gated by an Exec in flight, which Close leaves
// to that Exec. The jailer runs in its own process group with no Pdeathsig, so without this it
// would outlive the worker and keep writing the shared root after the host fenced. It takes
// no pool lock and waits for nothing: no gate, no guest, no storage.
func (p *pool) Kill() int {
	if k, ok := p.lc.(groupKiller); ok {
		return k.KillAll()
	}
	return 0
}

// errLauncherKilled is a Restore's failure after KillAll: the jailer it had just started was
// killed at once.
var errLauncherKilled = errors.New("firecracker: the launcher's VMs were killed (self-fence); refusing a new one")

// liveGroups records the process group of every jailer a launcher started and has not yet
// killed. A group is added right after its jailer starts and removed when it is signalled,
// before it is reaped, so a pid it holds cannot have been reused yet.
type liveGroups struct {
	kill func(pid int) error

	mu     sync.Mutex
	pids   map[int]struct{}
	killed bool // killAll ran: add refuses from then on
}

func newLiveGroups(kill func(pid int) error) *liveGroups {
	return &liveGroups{kill: kill, pids: map[int]struct{}{}}
}

// add records pid's group. It reports false once killAll has run; the caller then kills the
// group itself.
func (g *liveGroups) add(pid int) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.killed {
		return false
	}
	g.pids[pid] = struct{}{}
	return true
}

// wasKilled reports whether killAll has run.
func (g *liveGroups) wasKilled() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.killed
}

// remove forgets pid's group. Nil-safe, for a VM built without a launcher.
func (g *liveGroups) remove(pid int) {
	if g == nil {
		return
	}
	g.mu.Lock()
	delete(g.pids, pid)
	g.mu.Unlock()
}

// killAll SIGKILLs every recorded group and refuses later adds. The signals are sent under
// the lock, so a group removed concurrently is either signalled here or by its own kill: the
// second signal is harmless (an unreaped group still exists, or ESRCH), and is not counted
// as a failure.
func (g *liveGroups) killAll() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.killed = true
	for pid := range g.pids {
		_ = g.kill(pid)
	}
	n := len(g.pids)
	clear(g.pids)
	return n
}
