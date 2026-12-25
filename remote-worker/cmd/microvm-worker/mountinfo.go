package main

import (
	"bufio"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"
)

// sharedMount is the mount that holds the shared root, found once at start (after the root
// answered a probe, so the lookup cannot hang on it). The fence cuts it on storage doubt
// (umount2 MNT_FORCE): on CephFS the force aborts every request in flight and fails every later
// writeback, so nothing more of this host lands (host failover §6.7, plan 4b D5).
type sharedMount struct {
	Point, FSType string
	// Cuttable: a network filesystem (ceph, nfs, nfs4) and not /. Any other is left to
	// recovery's own umount -f.
	Cuttable bool
}

// describe is the start-up line that says what a fence will cut.
func (m sharedMount) describe(root string) string {
	cut := "no"
	if m.Cuttable {
		cut = "yes"
	}
	return fmt.Sprintf("shared root %s on %s (%s); forced unmount on storage doubt: %s", root, m.Point, m.FSType, cut)
}

// findMount is findMountIn for root with its symlinks resolved, as the kernel places it.
func findMount(mountinfo io.Reader, root string) (sharedMount, error) {
	r, err := filepath.EvalSymlinks(root)
	if err != nil {
		return sharedMount{}, fmt.Errorf("shared root %s: %w", root, err)
	}
	return findMountIn(mountinfo, r)
}

// findMountIn reads /proc/self/mountinfo and returns the mount whose point is the longest
// path prefix of root (absolute, resolved); of two on one point, the later, which is on top. A
// line it cannot read is an error: a guess could cut the wrong mount, or none.
func findMountIn(mountinfo io.Reader, root string) (sharedMount, error) {
	if !filepath.IsAbs(root) {
		return sharedMount{}, fmt.Errorf("shared root %q is not absolute", root)
	}
	root = filepath.Clean(root)
	var best sharedMount
	found := false
	sc := bufio.NewScanner(mountinfo)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for n := 1; sc.Scan(); n++ {
		line := sc.Text()
		if strings.TrimSpace(line) == "" {
			continue
		}
		point, fstype, err := mountinfoLine(line)
		if err != nil {
			return sharedMount{}, fmt.Errorf("mountinfo line %d (%q): %w", n, line, err)
		}
		if !under(root, point) || (found && len(point) < len(best.Point)) {
			continue
		}
		best = sharedMount{Point: point, FSType: fstype,
			Cuttable: point != "/" && (fstype == "ceph" || fstype == "nfs" || fstype == "nfs4")}
		found = true
	}
	if err := sc.Err(); err != nil {
		return sharedMount{}, fmt.Errorf("mountinfo: %w", err)
	}
	if !found {
		return sharedMount{}, fmt.Errorf("no mount holds %s", root)
	}
	return best, nil
}

// mountinfoLine is a line's mount point (field 5, its octal escapes decoded) and filesystem type
// (the first field after the " - " separator).
func mountinfoLine(line string) (point, fstype string, err error) {
	f := strings.Fields(line)
	sep := -1
	for i := 6; i < len(f); i++ {
		if f[i] == "-" {
			sep = i
			break
		}
	}
	if len(f) < 7 || sep < 0 || sep+1 >= len(f) {
		return "", "", fmt.Errorf("not a mountinfo line")
	}
	point, err = unescapeMount(f[4])
	if err != nil {
		return "", "", err
	}
	if !filepath.IsAbs(point) {
		return "", "", fmt.Errorf("mount point %q is not absolute", point)
	}
	return point, f[sep+1], nil
}

// unescapeMount decodes the kernel's \ooo escapes (space, tab, newline, backslash).
func unescapeMount(s string) (string, error) {
	if !strings.Contains(s, `\`) {
		return s, nil
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' {
			b.WriteByte(s[i])
			continue
		}
		if i+4 > len(s) {
			return "", fmt.Errorf("bad escape in %q", s)
		}
		v, err := strconv.ParseUint(s[i+1:i+4], 8, 8)
		if err != nil {
			return "", fmt.Errorf("bad escape in %q", s)
		}
		b.WriteByte(byte(v))
		i += 3
	}
	return b.String(), nil
}

// under reports whether path is point or below it.
func under(path, point string) bool {
	return point == "/" || path == point || strings.HasPrefix(path, point+"/")
}
