package egress

import "testing"

// A repo-scoped destination ("OWNER/REPO") must also cover git's smart-HTTP
// clone paths, which carry a ".git" after the repository name:
// https://host/OWNER/REPO.git/info/refs. See #1340.
func TestPrefixMatchesGitClonePath(t *testing.T) {
	const prefix = "/OWNER/REPO"
	for _, tc := range []struct {
		path string
		want bool
	}{
		{"/OWNER/REPO.git", true},
		{"/OWNER/REPO.git/info/refs", true},
		{"/OWNER/REPO.git/git-upload-pack", true},
		{"/OWNER/REPO.git/info/refs?service=git-upload-pack", true},
		{"/OWNER/REPO", true},
		{"/OWNER/REPO/archive/main.tar.gz", true},
		{"/OWNER/REPO.gitfoo/info/refs", false},
		{"/OWNER/REPO2.git/info/refs", false},
		{"/OWNER/REPOX", false},
		{"/OTHER/REPO.git/info/refs", false},
	} {
		if got := prefixMatches(prefix, tc.path); got != tc.want {
			t.Errorf("prefixMatches(%q, %q) = %v; want %v", prefix, tc.path, got, tc.want)
		}
	}
}

// With a broad host credential and a repo-scoped one, the clone URL must use
// the narrow credential, not inherit the broad host token.
func TestSelectForGitClonePath(t *testing.T) {
	set := []Credential{
		{Name: "host", PathPrefix: "/"},
		{Name: "repo", PathPrefix: "/OWNER/REPO"},
	}
	c, ok := selectFor(set, "/OWNER/REPO.git/info/refs")
	if !ok || c.Name != "repo" {
		t.Fatalf("selectFor chose %q (ok=%v); want the repo-scoped credential", c.Name, ok)
	}
}
