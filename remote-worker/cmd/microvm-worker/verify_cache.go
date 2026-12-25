package main

import (
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"log"
	"path/filepath"
	"strings"

	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// defaultVerifyCacheDir holds the worker's verify caches (vmpool/verifycache.go), one
// file per snapshot directory. The worker has no state directory of its own otherwise; this
// follows the host's /var/lib/moca-control-plane, root-owned like the snapshots it describes,
// and deliberately NOT inside SH_SNAPSHOT_DIR: snapshot directories are sealed read-only by
// build-snapshot.sh and replaced whole by its publish rename.
const defaultVerifyCacheDir = "/var/lib/moca-microvm-worker/verify-cache"

// verifyCachePath is the cache VerifyWith uses for snapDir, or "" for none.
//
//	SH_VERIFY_CACHE=0       no cache: every file hashed in full at every start (the old way)
//	SH_VERIFY_CACHE=1 / ""  the cache, at SH_VERIFY_CACHE_PATH if set, else
//	                        <dir>/<image>-<16 hex of sha256(canonical snapDir)>.json, where <dir> is
//	                        SH_VERIFY_CACHE_DIR if set (SBX0: under its own /srv/sbx), else
//	                        defaultVerifyCacheDir
//
// The default name depends only on the snapshot directory, so build-snapshot.sh's seed
// (microvm-worker -verify-snapshot DIR) and the worker that later serves DIR find the same
// file without sharing any setting. One file per snapshot also keeps workers that start
// together from overwriting each other's caches.
func verifyCachePath(get func(string) string, snapDir string) (string, error) {
	switch v := get("SH_VERIFY_CACHE"); v {
	case "0":
		return "", nil
	case "", "1":
	default:
		return "", fmt.Errorf("SH_VERIFY_CACHE=%q: want 0 (off) or 1 (on, the default)", v)
	}
	if p := get("SH_VERIFY_CACHE_PATH"); p != "" {
		if !filepath.IsAbs(p) {
			return "", fmt.Errorf("SH_VERIFY_CACHE_PATH=%q must be an absolute path", p)
		}
		return filepath.Clean(p), nil
	}
	dir := defaultVerifyCacheDir
	if d := get("SH_VERIFY_CACHE_DIR"); d != "" {
		if !filepath.IsAbs(d) {
			return "", fmt.Errorf("SH_VERIFY_CACHE_DIR=%q must be an absolute path", d)
		}
		dir = filepath.Clean(d)
	}
	canon := snapDir
	if real, err := filepath.EvalSymlinks(snapDir); err == nil {
		canon = real
	}
	if abs, err := filepath.Abs(canon); err == nil {
		canon = abs
	}
	sum := sha256.Sum256([]byte(canon))
	name := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-' {
			return r
		}
		return '_'
	}, filepath.Base(canon))
	return filepath.Join(dir, name+"-"+hex.EncodeToString(sum[:8])+".json"), nil
}

// runCLI is microvm-worker invoked with arguments; with none, main runs the worker. It has
// three modes, one per run:
//
//   - -verify-snapshot DIR: the full start-time verify of DIR (memfile included), recording
//     what matched in the cache the worker for DIR will read. build-snapshot.sh runs it after
//     publishing a snapshot, while the files are still in the page cache, so the first cold
//     start skips the re-hash too (Settle waits out the cache's ~2 s racy window for files the
//     build touched last). Exit 0 verified, 1 not, 2 usage.
//   - -probe-restore DIR: that verify, then one VM restored from DIR on this host
//     (probeRestore, probe_restore.go). Exit 0, 2, 3, 4 or 5, as probeRestore documents.
//   - -fence-times: the worker's fence terms, one JSON line on stdout (fenceTimes,
//     fence_times.go). Exit 0, or 2 for a setting the worker would refuse.
func runCLI(args []string, get func(string) string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("microvm-worker", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("verify-snapshot", "", "verify the snapshot in `DIR` against its manifest.json, "+
		"memfile included, and record the matches in the worker's verify cache (SH_VERIFY_CACHE, SH_VERIFY_CACHE_PATH); then exit")
	probe := fs.String("probe-restore", "", "verify the snapshot in `DIR` as -verify-snapshot does but in full (no verify cache), check its instance type, "+
		"then restore one VM from it on this host, run `true` and destroy it; then exit (0 ok, 2 usage or unverified, "+
		"3 other instance type, 4 the restore or the command failed, 5 the probe could not run on this host)")
	times := fs.Bool("fence-times", false, "print the worker's fence terms (selfFenceS, fsyncS, detectS, flushS, freezeS) as one JSON line, "+
		"read from its environment as the worker reads them; then exit (0 ok, 2 a setting the worker would refuse)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	modes := 0
	for _, on := range []bool{*dir != "", *probe != "", *times} {
		if on {
			modes++
		}
	}
	if modes != 1 || fs.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: microvm-worker            (the worker, configured by its environment)")
		fmt.Fprintln(stderr, "       microvm-worker -verify-snapshot DIR")
		fmt.Fprintln(stderr, "       microvm-worker -probe-restore DIR")
		fmt.Fprintln(stderr, "       microvm-worker -fence-times")
		return 2
	}
	if *times {
		return printFenceTimes(get, stdout, stderr)
	}
	if *probe != "" {
		return probeRestore(*probe, get, productionProbeHost(stderr))
	}
	logger := log.New(stderr, "", log.LstdFlags)
	man, where, code := verifySnapshot(*dir, get, "-verify-snapshot", logger)
	if code != 0 {
		return code
	}
	logger.Printf("microvm-worker: -verify-snapshot %s: verified (manifest %s), %s", *dir, man.Hash, where)
	return 0
}

// verifySnapshot is -verify-snapshot's check, shared with -probe-restore: DIR's manifest
// loaded and every file hashed against it, the memfile included, through the worker's verify
// cache. The failure is logged under mode; the code is 2 for a bad cache setting, 1 for a
// snapshot that does not verify, 0 with where naming the cache used.
func verifySnapshot(dir string, get func(string) string, mode string, logger *log.Logger) (man vmpool.Manifest, where string, code int) {
	cache, err := verifyCachePath(get, dir)
	if err != nil {
		logger.Printf("microvm-worker: %s: %v", mode, err)
		return man, "", 2
	}
	man, err = vmpool.LoadManifest(dir)
	if err != nil {
		logger.Printf("microvm-worker: %s: %v", mode, err)
		return man, "", 1
	}
	if err := man.VerifyWith(dir, vmpool.VerifyOptions{Memfile: true, Cache: cache, Settle: true, Logf: logger.Printf}); err != nil {
		logger.Printf("microvm-worker: %s: %v", mode, err)
		return man, "", 1
	}
	where = "no verify cache (SH_VERIFY_CACHE=0)"
	if cache != "" {
		where = "verify cache " + cache
	}
	return man, where, 0
}
