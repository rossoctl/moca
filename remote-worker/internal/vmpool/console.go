package vmpool

import "log"

// consoleTailer is the seam a VM implements to report its guest console: the last bytes
// the VMM wrote to its own stdout and stderr. On the Firecracker arm that is the guest's
// serial port (the template's boot args carry console=ttyS0, deploy/microvm/
// build-snapshot.sh), so a kernel panic and a guest-agent fatal both land there, beside
// Firecracker's own log and the jailer's errors.
//
// Optional like cpuReporter (diag.go), and nothing is logged for a VM without it rather
// than an empty console being claimed. The CHV arm does not implement it: its guest
// console already goes to a file of its own in the VM's run dir (chvGuestConsoleLog),
// which is retrievable on the host, if not by workspace_key from the journal.
type consoleTailer interface {
	ConsoleTail() string
}

// consoleLog is the guest-console line. Always on -- a guest crash is invisible otherwise,
// and the only route to it used to be editing the rig's extracted jailer copy by hand
// (#857 R5) -- and a variable so tests can capture it.
var consoleLog = log.Printf

// logConsoleTail writes one line, and only when the console has something on it. A
// restored guest is silent: it does not boot, and command output travels over vsock, not
// the serial port. So anything here is the guest in trouble, and a quiet console costs a
// line nobody has to filter out.
//
// The tail is one line (tailBuffer.String collapses newlines) and %q-quoted, so a journal
// shipper carries it as one record, and it is bounded by the buffer's own cap --
// jailerOutputTail, 4 KiB, which is a panic's last few frames rather than all of it.
//
// It carries NO command text or output: the console cannot see them. It can carry whatever
// the guest itself printed, which is why it is quoted rather than interpolated raw.
func logConsoleTail(key string, vm VM, reason string) {
	t, ok := vm.(consoleTailer)
	if !ok {
		return
	}
	// "(none)" is tailBuffer's empty answer, written for an error message that has to say
	// something; a log line does not have to exist at all.
	if tail := t.ConsoleTail(); tail != "" && tail != "(none)" {
		consoleLog("vmpool: console workspace_key=%q vm=%s reason=%s tail=%q", key, vmID(vm), reason, tail)
	}
}
