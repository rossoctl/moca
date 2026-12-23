package vmpool

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// The jail's workspace.img under FirecrackerOptions.BindWorkspace. A hardlink needs the jail
// (under the host-local chroot base) and the run's image (under the workspace root) on one
// filesystem, and a shared workspace root is a different one, so bind mode puts an empty file in
// the jail and bind-mounts the run's image over it. The rule everything below serves: a mount is
// never unlinked through. Every path that removes a jail unmounts its workspace.img first, and
// keeps the jail if that fails.
//
// Variables so a test can drive the bind paths without root or Linux. Production values are in
// jail_mount_linux.go; elsewhere they return errBindUnsupported (jail_mount_other.go).
var (
	// bindMount bind-mounts src over dst, read-write. dst must already exist as a file.
	bindMount = sysBindMount
	// unmountFile unmounts path. Nothing mounted there (EINVAL), or no path at all (ENOENT, a
	// jail torn down before its workspace.img was created), is nil.
	unmountFile = sysUnmountFile
	// detachMount lazily unmounts path (MNT_DETACH), for the start-up sweep: the process that
	// held it is gone, so nothing is left to wait for.
	detachMount = sysDetachMount
	// mountPointsUnder lists the mount points strictly under root, from /proc/self/mountinfo.
	mountPointsUnder = sysMountPointsUnder
)

// errBindUnsupported is what the mount seams return off Linux.
var errBindUnsupported = errors.New("vmpool: bind-mounted workspaces need linux")

// unmountJailWorkspace unmounts the jail's workspace.img, the step before any removal of a
// bind-mode jail. An error means the jail must be kept: RemoveAll would unlink through the mount
// into the run's image.
func unmountJailWorkspace(jailRoot string) error {
	path := filepath.Join(jailRoot, "workspace.img")
	if err := unmountFile(path); err != nil {
		return fmt.Errorf("unmount %s, keeping the jail: %w", path, err)
	}
	return nil
}

// SweepJailMounts detaches every mount point under chrootBase, which only a previous process can
// have left: run at start-up in shared-workspace mode, before vmpool.New, so no jail of this
// process exists yet. It returns how many it detached. A mount it cannot detach is reported and
// the rest are still tried. chrootBase itself is not touched, even if it is a mount point.
//
// The caller must own chrootBase exclusively: the sweep cannot tell a stale mount from a live
// one, so it detaches every mount under the base, a running worker's included.
func SweepJailMounts(chrootBase string) (int, error) {
	base := filepath.Clean(chrootBase) + string(filepath.Separator)
	points, err := mountPointsUnder(base)
	if err != nil {
		return 0, fmt.Errorf("vmpool: list mounts under %s: %w", chrootBase, err)
	}
	var under []string
	for _, p := range points {
		if strings.HasPrefix(p, base) {
			under = append(under, p)
		}
	}
	// Deepest first, so a mount nested in another is detached before its parent.
	sort.Sort(sort.Reverse(sort.StringSlice(under)))
	n := 0
	var errs []error
	for _, p := range under {
		if err := detachMount(p); err != nil {
			errs = append(errs, fmt.Errorf("vmpool: detach %s: %w", p, err))
			continue
		}
		n++
	}
	return n, errors.Join(errs...)
}

// parseMountPoints returns the mount points in a mountinfo stream that start with prefix. The
// mount point is the fifth field, with space, tab, newline and backslash octal-escaped
// (proc_pid_mountinfo(5)).
func parseMountPoints(r io.Reader, prefix string) ([]string, error) {
	var out []string
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 {
			continue
		}
		if p := unescapeMountInfo(fields[4]); strings.HasPrefix(p, prefix) {
			out = append(out, p)
		}
	}
	return out, sc.Err()
}

func unescapeMountInfo(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if v, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}
