package vmpool

import (
	"slices"
	"testing"

	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
)

// Ruling P5-R37: a microVM worker advertises CapabilityLeaseProcessesV1 in Hello when,
// and only when, it can serve the process kinds (LeaseProcessesSupported), so the relay
// refuses a process kind before it reaches a worker that would run it as a command.
func TestHelloCapabilitiesAdvertiseLeaseProcessesOnlyWhenSupported(t *testing.T) {
	probed := []string{"bash", "git", "python3"}
	cases := []struct {
		name     string
		vmm      VMMKind
		features []string
		want     bool
	}{
		{"firecracker with lease-v1 and lease-processes-v1", Firecracker, []string{FeatureLeaseV1, FeatureLeaseProcessesV1}, true},
		{"firecracker with lease-v1 only", Firecracker, []string{FeatureLeaseV1}, false},
		{"firecracker with lease-processes-v1 but no lease-v1", Firecracker, []string{FeatureLeaseProcessesV1}, false},
		{"firecracker with no features", Firecracker, nil, false},
		{"cloud hypervisor with both features", CloudHypervisor, []string{FeatureLeaseV1, FeatureLeaseProcessesV1}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := HelloCapabilities(Config{VMM: c.vmm, ManifestFeatures: c.features}, probed)
			if has := slices.Contains(got, CapabilityLeaseProcessesV1); has != c.want {
				t.Fatalf("HelloCapabilities = %v: has %s = %v, want %v", got, CapabilityLeaseProcessesV1, has, c.want)
			}
			// The probed capabilities pass through unchanged and in order.
			if !slices.Equal(got[:len(probed)], probed) {
				t.Fatalf("HelloCapabilities = %v, want it to start with the probed %v", got, probed)
			}
		})
	}
	if CapabilityLeaseProcessesV1 != "sbx:lease-processes-v1" {
		t.Fatalf("CapabilityLeaseProcessesV1 = %q: the relay matches the exact string sbx:lease-processes-v1", CapabilityLeaseProcessesV1)
	}
}

// A microVM worker advertises CapabilityLeaseHintsV1 when it serves leases and its hints are
// not off; the relay sends hints only to a worker that does.
func TestHelloCapabilitiesAdvertiseLeaseHints(t *testing.T) {
	lease := []string{FeatureLeaseV1}
	cases := []struct {
		name     string
		vmm      VMMKind
		features []string
		hints    LeaseHintsMode
		want     int
	}{
		{"shadow with lease", Firecracker, lease, LeaseHintsShadow, 1},
		{"on with lease", Firecracker, lease, LeaseHintsOn, 1},
		{"off with lease", Firecracker, lease, LeaseHintsOff, 0},
		{"shadow without lease-v1", Firecracker, nil, LeaseHintsShadow, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := HelloCapabilities(Config{VMM: c.vmm, ManifestFeatures: c.features, LeaseHints: c.hints},
				[]string{"bash", CapabilityLeaseHintsV1})
			if n := countOf(got, CapabilityLeaseHintsV1); n != c.want {
				t.Fatalf("HelloCapabilities = %v: %s %d times, want %d", got, CapabilityLeaseHintsV1, n, c.want)
			}
		})
	}
	if CapabilityLeaseHintsV1 != "sbx:lease-hints-v1" {
		t.Fatalf("CapabilityLeaseHintsV1 = %q: the relay matches the exact string sbx:lease-hints-v1", CapabilityLeaseHintsV1)
	}
}

// A manifest that itself lists the reserved name (a build script's mistake, or a probe of
// a tool by that name) never passes it on: only the worker's own rule advertises it.
func TestHelloCapabilitiesNeverPassOnAReservedNameFromTheManifest(t *testing.T) {
	got := HelloCapabilities(Config{VMM: Firecracker, ManifestFeatures: []string{FeatureLeaseV1}},
		[]string{"bash", CapabilityLeaseProcessesV1})
	if slices.Contains(got, CapabilityLeaseProcessesV1) {
		t.Fatalf("HelloCapabilities = %v: passed on the manifest's reserved %s without lease-processes-v1", got, CapabilityLeaseProcessesV1)
	}
	if !slices.Equal(got, []string{"bash", CapabilityMovedMarksV1, wexec.ReleaseCapability}) {
		t.Fatalf("HelloCapabilities = %v, want [bash %s %s]", got, CapabilityMovedMarksV1, wexec.ReleaseCapability)
	}
	got = HelloCapabilities(Config{VMM: Firecracker, ManifestFeatures: []string{FeatureLeaseV1, FeatureLeaseProcessesV1}},
		[]string{CapabilityLeaseProcessesV1, "bash"})
	if n := countOf(got, CapabilityLeaseProcessesV1); n != 1 {
		t.Fatalf("HelloCapabilities = %v: %s %d times, want once", got, CapabilityLeaseProcessesV1, n)
	}
}

func countOf(xs []string, x string) int {
	n := 0
	for _, v := range xs {
		if v == x {
			n++
		}
	}
	return n
}

// Every vmpool worker serves Release (#338), so every Hello carries sbx:release-v1 once,
// and a manifest's own copy of it is never passed on.
func TestHelloCapabilitiesAlwaysAdvertiseReleaseOnce(t *testing.T) {
	for _, cfg := range []Config{{VMM: Firecracker}, {VMM: CloudHypervisor},
		{VMM: Firecracker, ManifestFeatures: []string{FeatureLeaseV1, FeatureLeaseProcessesV1}}} {
		got := HelloCapabilities(cfg, []string{wexec.ReleaseCapability, "bash"})
		if n := countOf(got, wexec.ReleaseCapability); n != 1 {
			t.Fatalf("HelloCapabilities(%v) = %v: %s %d times, want once", cfg.VMM, got, wexec.ReleaseCapability, n)
		}
		if got[0] != "bash" || got[len(got)-1] != wexec.ReleaseCapability {
			t.Fatalf("HelloCapabilities(%v) = %v, want the probed bash first and %s last", cfg.VMM, got, wexec.ReleaseCapability)
		}
	}
	if wexec.ReleaseCapability != "sbx:release-v1" {
		t.Fatalf("ReleaseCapability = %q: a relay matches the exact string sbx:release-v1", wexec.ReleaseCapability)
	}
}

// Plan 5 final review I5: every vmpool worker advertises the moved marks, whatever its VMM,
// snapshot or manifest, once; the control plane gates an undo on the exact string.
func TestHelloCapabilitiesAdvertiseMovedMarks(t *testing.T) {
	for _, cfg := range []Config{
		{VMM: Firecracker},
		{VMM: Firecracker, ManifestFeatures: []string{FeatureLeaseV1, FeatureLeaseProcessesV1}},
		{VMM: CloudHypervisor},
	} {
		got := HelloCapabilities(cfg, []string{"bash", CapabilityMovedMarksV1})
		if n := countOf(got, CapabilityMovedMarksV1); n != 1 {
			t.Fatalf("HelloCapabilities(%+v) = %v: %s %d times, want once", cfg, got, CapabilityMovedMarksV1, n)
		}
	}
	if CapabilityMovedMarksV1 != "sbx:moved-marks-v1" {
		t.Fatalf("CapabilityMovedMarksV1 = %q: the control plane matches the exact string sbx:moved-marks-v1", CapabilityMovedMarksV1)
	}
}
