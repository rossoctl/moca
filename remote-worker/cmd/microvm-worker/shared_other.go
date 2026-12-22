//go:build !linux

package main

import "errors"

// syncfs is Linux-only, as shared mode is (sharedConfig refuses it elsewhere).
var syncfs = func(string) error { return errors.New("syncfs: shared mode is Linux-only") }
