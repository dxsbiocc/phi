//go:build !windows

package main

import (
	"fmt"
	"io"
)

func sandboxExecCLI(_ []string, _ io.Reader, _ io.Writer, _ io.Writer) error {
	return fmt.Errorf("sandbox-exec is only supported on Windows")
}
