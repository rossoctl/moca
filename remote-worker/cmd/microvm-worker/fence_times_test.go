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
	want := map[string]int64{"selfFenceS": 60, "fsyncS": 30, "detectS": 40, "flushS": 60}
	if len(got) != len(want) {
		t.Errorf("-fence-times = %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("-fence-times %s = %d, want %d (all: %v)", k, got[k], v, got)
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

// A value the worker would refuse is exit 2, naming the variable; nothing is printed.
func TestFenceTimesBadEnvExits2(t *testing.T) {
	for _, kv := range []map[string]string{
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
