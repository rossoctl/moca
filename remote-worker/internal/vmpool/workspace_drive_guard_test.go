package vmpool

import (
	"strings"
	"testing"
)

// TestWorkspaceMBIsOutsideTheHash pins that a snapshot carrying workspace_mb still
// verifies: the field is like Features, outside ComputeHash, so a worker built before it
// existed accepts the manifest (and this worker keeps accepting manifests that lack it).
func TestWorkspaceMBIsOutsideTheHash(t *testing.T) {
	base := Manifest{
		HashVersion: HashVersionAll, Image: "py312", VMM: string(Firecracker),
		InstanceType: "m7i.metal-24xl", Kernel: "6.1.0", GuestRAMMB: 2048,
		KernelSHA256: "k", RootfsSHA256: "r", AgentSHA256: "a",
		VMStateSHA256: "v", MemfileSHA256: "m",
	}
	before, err := base.ComputeHash()
	if err != nil {
		t.Fatalf("ComputeHash: %v", err)
	}
	base.WorkspaceMB = 4096
	after, err := base.ComputeHash()
	if err != nil {
		t.Fatalf("ComputeHash with workspace_mb: %v", err)
	}
	if before != after {
		t.Fatalf("workspace_mb changed the manifest hash: %s -> %s", before, after)
	}
}

func TestCheckWorkspaceImage(t *testing.T) {
	for _, tc := range []struct {
		name    string
		driveMB int64 // manifest workspace_mb; 0 = a snapshot built before the field
		imageMB int64 // the worker's SH_WORKSPACE_IMAGE_MB
		wantErr bool
		// named are substrings the refusal must carry: both sizes, so the operator sees
		// exactly which snapshot to rebuild or which value to lower.
		named []string
	}{
		{name: "legacy drive, default image", driveMB: 0, imageMB: 2048},
		{name: "legacy drive, smaller image", driveMB: 0, imageMB: 1024},
		{name: "legacy drive, larger image", driveMB: 0, imageMB: 2049, wantErr: true,
			named: []string{"2049", "2048", "2 GiB", "#907"}},
		{name: "recorded drive, equal image", driveMB: 4096, imageMB: 4096},
		{name: "recorded drive, smaller image", driveMB: 4096, imageMB: 1024},
		{name: "recorded drive, larger image", driveMB: 4096, imageMB: 4097, wantErr: true,
			named: []string{"4097", "4096", "workspace_mb", "#907"}},
		{name: "recorded drive, old default image", driveMB: 4096, imageMB: 2048},
		{name: "unset image takes the launcher default", driveMB: 0, imageMB: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := CheckWorkspaceImage(Manifest{Image: "py312", WorkspaceMB: tc.driveMB}, "py312", tc.imageMB)
			if tc.wantErr != (err != nil) {
				t.Fatalf("CheckWorkspaceImage(drive=%d, image=%d) = %v, wantErr=%v", tc.driveMB, tc.imageMB, err, tc.wantErr)
			}
			if tc.wantErr {
				for _, want := range tc.named {
					if !strings.Contains(err.Error(), want) {
						t.Errorf("refusal does not name %q: %v", want, err)
					}
				}
			}
		})
	}
}
