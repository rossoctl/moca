//go:build !linux

package main

import "errors"

// syncfs and cutMount are Linux-only, as shared mode is (sharedConfig refuses it elsewhere).
var syncfs = func(string) error { return errors.New("syncfs: shared mode is Linux-only") }

func cutMount(string) error { return errors.New("forced unmount: shared mode is Linux-only") }
