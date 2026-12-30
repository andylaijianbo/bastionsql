// Package pythonsandbox runs user-supplied Python transform scripts in a
// separate process with a hard timeout and, on Unix, CPU, memory and file-size
// rlimits. It is defence in depth, not a security boundary: deploy the binary
// in a container without network access and with a read-only root filesystem.
package pythonsandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

const (
	maxScriptBytes  = 64 * 1024
	maxOutputBytes  = 8 * 1024 * 1024
	maxStderrBytes  = 4 * 1024
	defaultMemoryMB = 128
	minimumTimeout  = 100 * time.Millisecond
	timeoutGrace    = 2 * time.Second
)

// bootstrap is executed with `python -I -B -c`. It applies rlimits, reads the
// JSON payload from stdin, loads the transform script from argv[1], calls
// transform(payload) and writes JSON to stdout.
const bootstrap = `
import json, os, sys
try:
    import resource
    cpu = max(1, int(os.environ.get("BBS_CPU_SECONDS", "5")))
    mem = max(16, int(os.environ.get("BBS_MEMORY_MB", "128"))) * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 1))
    if hasattr(resource, "RLIMIT_AS"):
        resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
except Exception:
    pass
sys.setrecursionlimit(200)
payload = json.load(sys.stdin)
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    source = fh.read()
ns = {"__name__": "__bastionsql_transform__"}
exec(compile(source, "<bastionsql-transform>", "exec"), ns)
fn = ns.get("transform")
if not callable(fn):
    raise SystemExit("transform(payload) function is required")
result = fn(payload)
json.dump(result, sys.stdout, ensure_ascii=False, default=str)
`

// Runner executes transform scripts with a fixed interpreter.
type Runner struct {
	bin string
}

// NewRunner resolves bin. An empty bin uses python3 (python on Windows).
func NewRunner(bin string) (*Runner, error) {
	if strings.TrimSpace(bin) == "" {
		if runtime.GOOS == "windows" {
			bin = "python"
		} else {
			bin = "python3"
		}
	}
	abs, err := exec.LookPath(bin)
	if err != nil {
		return nil, fmt.Errorf("python interpreter %q not found: %w", bin, err)
	}
	return &Runner{bin: abs}, nil
}

// Result is the transformed output.
type Result struct {
	Rows      []map[string]any
	Truncated bool
}

// Transform sends payload as JSON to script and returns its JSON rows. The
// script must define transform(payload) and may return a list of objects or an
// object with "rows" and optional "truncated".
func (r *Runner) Transform(ctx context.Context, script string, payload any, timeout time.Duration, memoryMB int) (Result, error) {
	if r == nil || r.bin == "" {
		return Result{}, berr.New(berr.CodeDatasourceUnavailable, "Python transform sandbox is not configured")
	}
	if strings.TrimSpace(script) == "" || len(script) > maxScriptBytes {
		return Result{}, berr.New(berr.CodeValidationFailed, "python.script must be between 1 and 65536 bytes")
	}
	if timeout < minimumTimeout {
		timeout = minimumTimeout
	}
	if memoryMB <= 0 {
		memoryMB = defaultMemoryMB
	}

	dir, err := os.MkdirTemp("", "bastion-py-*")
	if err != nil {
		return Result{}, berr.Internal(berr.CodeExecutionFailed, "Create python sandbox directory", err)
	}
	defer func() { _ = os.RemoveAll(dir) }()
	scriptPath := filepath.Join(dir, "transform.py")
	if err := os.WriteFile(scriptPath, []byte(script), 0o400); err != nil {
		return Result{}, berr.Internal(berr.CodeExecutionFailed, "Write python transform script", err)
	}
	input, err := json.Marshal(payload)
	if err != nil {
		slog.Warn("encode python transform input", "error", err)
		return Result{}, berr.Internal(berr.CodeValidationFailed, "Encode python transform input", err)
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout+timeoutGrace)
	defer cancel()
	cmd := exec.CommandContext(runCtx, r.bin, "-I", "-B", "-c", bootstrap, scriptPath)
	cmd.Dir = dir
	cmd.Env = sandboxEnv(timeout, memoryMB)
	cmd.Stdin = bytes.NewReader(input)
	var stdout, stderr bytes.Buffer
	outW := &limitedWriter{w: &stdout, remaining: maxOutputBytes}
	errW := &limitedWriter{w: &stderr, remaining: maxStderrBytes}
	cmd.Stdout = outW
	cmd.Stderr = errW

	runErr := cmd.Run()
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return Result{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Python transform exceeded %s", timeout), map[string]any{"retry": false})
	}
	if outW.overflow {
		return Result{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Python transform output exceeds %d bytes", maxOutputBytes))
	}
	if runErr != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = runErr.Error()
		}
		return Result{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Python transform failed: %s", detail))
	}
	return decodeResult(stdout.Bytes())
}

func sandboxEnv(timeout time.Duration, memoryMB int) []string {
	env := []string{
		"BBS_CPU_SECONDS=" + fmt.Sprintf("%d", int(timeout.Seconds())+1),
		"BBS_MEMORY_MB=" + fmt.Sprintf("%d", memoryMB),
		"PYTHONIOENCODING=utf-8",
		"PYTHONDONTWRITEBYTECODE=1",
	}
	for _, key := range []string{"PATH", "SYSTEMROOT", "TEMP", "TMP"} {
		if v, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+v)
		}
	}
	return env
}

func decodeResult(raw []byte) (Result, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return Result{Rows: []map[string]any{}}, nil
	}
	var rows []map[string]any
	if err := json.Unmarshal(raw, &rows); err == nil {
		if rows == nil {
			rows = []map[string]any{}
		}
		return Result{Rows: rows}, nil
	}
	var envelope struct {
		Rows      []map[string]any `json:"rows"`
		Truncated bool             `json:"truncated"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return Result{}, berr.New(berr.CodeExecutionFailed, "Python transform must return a JSON array of objects or {\"rows\": [...]}")
	}
	if envelope.Rows == nil {
		envelope.Rows = []map[string]any{}
	}
	return Result{Rows: envelope.Rows, Truncated: envelope.Truncated}, nil
}

// limitedWriter truncates output instead of growing without bound.
type limitedWriter struct {
	w         io.Writer
	remaining int
	overflow  bool
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.remaining <= 0 {
		l.overflow = true
		return len(p), nil
	}
	toWrite := p
	if len(toWrite) > l.remaining {
		toWrite = toWrite[:l.remaining]
		l.overflow = true
	}
	n, err := l.w.Write(toWrite)
	l.remaining -= n
	if err != nil {
		return n, err
	}
	return len(p), nil
}
