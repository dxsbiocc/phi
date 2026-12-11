//go:build windows

package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

const (
	jobObjectExtendedLimitInformationClass   = 9
	jobObjectLimitKillOnJobClose             = 0x00002000
	jobObjectLimitDieOnUnhandledException    = 0x00000400
	processSetQuota                          = 0x0100
	processTerminate                         = 0x0001
	winJobObjectBackendName                  = "win-job-object"
)

type jobObjectBasicLimitInformation struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectExtendedLimitInformation struct {
	BasicLimitInformation jobObjectBasicLimitInformation
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

var (
	kernel32DLL                 = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObjectW        = kernel32DLL.NewProc("CreateJobObjectW")
	procSetInformationJobObject = kernel32DLL.NewProc("SetInformationJobObject")
	procAssignProcessToJob      = kernel32DLL.NewProc("AssignProcessToJobObject")
)

func createKillOnCloseJobObject() (syscall.Handle, error) {
	r1, _, err := procCreateJobObjectW.Call(0, 0)
	if r1 == 0 {
		return 0, fmt.Errorf("CreateJobObjectW failed: %w", err)
	}
	job := syscall.Handle(r1)
	var info jobObjectExtendedLimitInformation
	info.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose | jobObjectLimitDieOnUnhandledException
	ok, _, setErr := procSetInformationJobObject.Call(
		uintptr(job),
		uintptr(jobObjectExtendedLimitInformationClass),
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if ok == 0 {
		_ = syscall.CloseHandle(job)
		return 0, fmt.Errorf("SetInformationJobObject failed: %w", setErr)
	}
	return job, nil
}

func assignPidToJob(job syscall.Handle, pid int) error {
	hProc, err := syscall.OpenProcess(processSetQuota|processTerminate, false, uint32(pid))
	if err != nil {
		return fmt.Errorf("OpenProcess(%d) failed: %w", pid, err)
	}
	defer syscall.CloseHandle(hProc)
	ok, _, assignErr := procAssignProcessToJob.Call(uintptr(job), uintptr(hProc))
	if ok == 0 {
		return fmt.Errorf("AssignProcessToJobObject failed: %w", assignErr)
	}
	return nil
}

type sandboxProbeResponse struct {
	OK      bool   `json:"ok"`
	Backend string `json:"backend"`
}

func sandboxExecCLI(args []string, input io.Reader, output, errorOutput io.Writer) error {
	flags := flag.NewFlagSet("sandbox-exec", flag.ContinueOnError)
	flags.SetOutput(errorOutput)
	probe := flags.Bool("probe", false, "verify Windows Job Object support")
	shell := flags.String("shell", "powershell", "shell kind: powershell or bash")
	cwd := flags.String("cwd", "", "working directory")
	commandB64 := flags.String("command-b64", "", "base64-encoded UTF-8 command text")
	if err := flags.Parse(args); err != nil {
		return err
	}

	if *probe {
		job, err := createKillOnCloseJobObject()
		if err != nil {
			return err
		}
		_ = syscall.CloseHandle(job)
		return json.NewEncoder(output).Encode(sandboxProbeResponse{
			OK:      true,
			Backend: winJobObjectBackendName,
		})
	}

	var commandText string
	if *commandB64 != "" {
		decoded, err := base64.StdEncoding.DecodeString(*commandB64)
		if err != nil {
			return invalidArgument(fmt.Sprintf("invalid --command-b64 payload: %v", err))
		}
		commandText = string(decoded)
	} else {
		rest := flags.Args()
		if len(rest) != 1 || rest[0] == "" {
			return invalidArgument("sandbox-exec requires --command-b64 or exactly one command argument")
		}
		commandText = rest[0]
	}

	var cmd *exec.Cmd
	switch *shell {
	case "powershell":
		cmd = exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", commandText)
	case "bash":
		cmd = exec.Command("bash", "-c", commandText)
	default:
		return invalidArgument(fmt.Sprintf("unsupported sandbox-exec shell: %s", *shell))
	}

	if *cwd != "" {
		cmd.Dir = *cwd
	}
	cmd.Stdin = input
	cmd.Stdout = output
	cmd.Stderr = errorOutput
	cmd.Env = os.Environ()

	job, err := createKillOnCloseJobObject()
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(job)

	if err := cmd.Start(); err != nil {
		return err
	}
	// Best-effort attach to Job Object so child trees are terminated when parent exits.
	_ = assignPidToJob(job, cmd.Process.Pid)

	if err := cmd.Wait(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			// Return empty message so main() preserves the child exit code without
			// polluting stderr with a spurious "exit status N" line.
			return &attachError{exitCode: exitErr.ExitCode(), message: ""}
		}
		return err
	}
	return nil
}
