//go:build !linux

package vmpool

func sysBindMount(string, string) error            { return errBindUnsupported }
func sysUnmountFile(string) error                  { return errBindUnsupported }
func sysDetachMount(string) error                  { return errBindUnsupported }
func sysMountPointsUnder(string) ([]string, error) { return nil, errBindUnsupported }
