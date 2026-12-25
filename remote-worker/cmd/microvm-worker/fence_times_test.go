package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// fenceTimesOut runs -fence-times with env, returning its exit code and the JSON it printed.
func fenceTimesOut(t *testing.T, env map[string]string) (int, map[string]int64, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := runCLI([]string{"-fence-times"}, envOf(env), &stdout, &stderr)
	var got map[string]int64
	if code == 0 {
		if strings.Count(stdout.String(), "\n") != 1 {
			t.Fatalf("-fence-times printed %q, want one line", stdout.String())
		}
		if err := json.Unmarshal(stdout.Bytes(), &got); err != nil {
			t.Fatalf("-fence-times printed %q: %v", stdout.String(), err)
		}
	}
	return code, got, stderr.String()
}

func TestFenceTimesDefaults(t *testing.T) {
	code, got, stderr := fenceTimesOut(t, nil)
	if code != 0 {
		t.Fatalf("-fence-times = %d, want 0 (stderr %q)", code, stderr)
	}
	want := map[string]int64{"selfFenceS": 60, "fsyncS": 30, "detectS": 40, "flushS": 60, "freezeS": 6}
	if len(got) != len(want) {
		t.Errorf("-fence-times = %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("-fence-times %s = %d, want %d (all: %v)", k, got[k], v, got)
		}
	}
}

// freezeS is FreezeTick + FreezeBound, a constant: the most a thaw can precede the worker's notice
// (plan 4b D4), which the control plane adds to T_ceph. No setting changes it.
func TestFenceTimesFreezeS(t *testing.T) {
	for _, env := range []map[string]string{nil, {"SH_RELAY_LIVENESS": "1", "SH_WORKER_SELF_FENCE_SECONDS": "5"}} {
		code, got, stderr := fenceTimesOut(t, env)
		if code != 0 || got["freezeS"] != 6 {
			t.Errorf("-fence-times with %v = %d %v (stderr %q), want freezeS 6", env, code, got, stderr)
		}
	}
}

func TestFenceTimesEnvOverrides(t *testing.T) {
	code, got, stderr := fenceTimesOut(t, map[string]string{"SH_WORKER_SELF_FENCE_SECONDS": "45", "SH_EXEC_FSYNC_SECONDS": "12"})
	if code != 0 {
		t.Fatalf("-fence-times = %d, want 0 (stderr %q)", code, stderr)
	}
	if got["selfFenceS"] != 45 || got["fsyncS"] != 12 || got["detectS"] != 40 || got["flushS"] != 60 {
		t.Errorf("-fence-times = %v, want selfFenceS 45, fsyncS 12, detectS 40, flushS 60", got)
	}
}

// detectS is what the worker enforces: with SH_RELAY_LIVENESS=1 it requires the relay's
// frames and ends an attach session.LivenessDeadline after the last one, 15; otherwise (unset or
// 0) a relay may send none, and the keepalive's 30 + 10 is what it can count on.
func TestFenceTimesDetectFollowsRelayLiveness(t *testing.T) {
	for v, want := range map[string]int64{"": 40, "0": 40, "1": 15} {
		code, got, stderr := fenceTimesOut(t, map[string]string{"SH_RELAY_LIVENESS": v})
		if code != 0 {
			t.Fatalf("-fence-times with SH_RELAY_LIVENESS=%q = %d, want 0 (stderr %q)", v, code, stderr)
		}
		if got["detectS"] != want || got["selfFenceS"] != 60 || got["fsyncS"] != 30 || got["flushS"] != 60 {
			t.Errorf("-fence-times with SH_RELAY_LIVENESS=%q = %v, want detectS %d and the other defaults", v, got, want)
		}
	}
}

// SH_WORKSPACE_SHARED does not change detectS: the agent's runs never carry it (fence_env), and an
// unshared worker that reports 15 without enforcing it writes no shared root, so no takeover waits
// on it.
func TestFenceTimesDetectIgnoresSharedMode(t *testing.T) {
	for _, shared := range []string{"", "0", "1"} {
		code, got, stderr := fenceTimesOut(t, map[string]string{"SH_RELAY_LIVENESS": "1", "SH_WORKSPACE_SHARED": shared})
		if code != 0 || got["detectS"] != 15 {
			t.Errorf("-fence-times with SH_RELAY_LIVENESS=1 SH_WORKSPACE_SHARED=%q = %d %v (stderr %q), want detectS 15", shared, code, got, stderr)
		}
	}
}

// A value the worker would refuse is exit 2, naming the variable; nothing is printed.
func TestFenceTimesBadEnvExits2(t *testing.T) {
	for _, kv := range []map[string]string{
		{"SH_RELAY_LIVENESS": "2"},
		{"SH_RELAY_LIVENESS": "true"},
		{"SH_WORKER_SELF_FENCE_SECONDS": "0"},
		{"SH_WORKER_SELF_FENCE_SECONDS": "1m"},
		{"SH_EXEC_FSYNC_SECONDS": "-3"},
		{"SH_EXEC_FSYNC_SECONDS": "99999999999999999"},
	} {
		var stdout, stderr bytes.Buffer
		if code := runCLI([]string{"-fence-times"}, envOf(kv), &stdout, &stderr); code != 2 {
			t.Errorf("-fence-times with %v = %d, want 2", kv, code)
		}
		for k := range kv {
			if !strings.Contains(stderr.String(), k) {
				t.Errorf("-fence-times with %v: stderr %q does not name %s", kv, stderr.String(), k)
			}
		}
		if stdout.Len() != 0 {
			t.Errorf("-fence-times with %v printed %q", kv, stdout.String())
		}
	}
}

func TestRunCLIFenceTimesUsage(t *testing.T) {
	for _, args := range [][]string{
		{"-fence-times", "extra"},
		{"-fence-times", "-verify-snapshot", "/b"},
		{"-fence-times", "-probe-restore", "/b"},
	} {
		if code := runCLI(args, envOf(nil), &bytes.Buffer{}, &bytes.Buffer{}); code != 2 {
			t.Errorf("runCLI(%q) = %d, want 2", args, code)
		}
	}
}
